// tidysum-phone puts Tidysum on its owner's own Tailscale network, so their phone can open it away
// from home (decision 0018). It joins the network as a device of its own (Tailscale's tsnet, so
// the computer needs no Tailscale app), and passes requests from the owner's own devices to the
// Tidysum page on loopback. Nothing listens on the internet.
//
//	tidysum-phone --dir <dir> --target http://127.0.0.1:8080   run (as a background service)
//	tidysum-phone --dir <dir> logout                            sign this device out and exit
//
// It writes <dir>/status.json for Tidysum to show (state, sign-in link, address), and reads the
// secret Tidysum generated from <dir>/secret: every request it passes on carries it, which is how
// Tidysum tells a request from the owner's phone from a web page trying to reach it.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/envknob"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
)

// version is set at build time (-ldflags "-X main.version=..."), and reported in status.json.
var version = "dev"

// SecretHeader carries the shared secret to Tidysum. Requests arriving with one are refused, so
// only this program can set it.
const SecretHeader = "X-Tidysum-Phone"

// Status is what status.json holds; src/phone/phone.ts reads it.
type Status struct {
	Version string `json:"version"`
	// State: starting, needs_login, needs_https, running, stopped, or error.
	State string `json:"state"`
	// AuthURL: where the owner signs in to Tailscale, while State is needs_login.
	AuthURL string `json:"authUrl,omitempty"`
	// EnableURL: Tailscale's one-click page that turns on HTTPS, while State is needs_https.
	EnableURL string `json:"enableUrl,omitempty"`
	// DNSName: this device's address on the owner's network (tidysum.example.ts.net).
	DNSName string `json:"dnsName,omitempty"`
	// URL: the address the phone opens.
	URL string `json:"url,omitempty"`
	// Owner: the Tailscale login this device belongs to, the only one let in.
	Owner     string    `json:"owner,omitempty"`
	KeyExpiry string    `json:"keyExpiry,omitempty"`
	Error     string    `json:"error,omitempty"`
	UpdatedAt time.Time `json:"updatedAt"`
}

func main() {
	dir := flag.String("dir", "", "state folder (Tidysum's phone folder)")
	target := flag.String("target", "http://127.0.0.1:8080", "the Tidysum page to pass requests to")
	hostname := flag.String("hostname", "tidysum", "this device's name on the owner's network")
	flag.Parse()
	if *dir == "" {
		log.Fatal("--dir is required")
	}
	// No logs go to Tailscale's log service: this device's activity stays on this computer.
	envknob.SetNoLogsNoSupport()

	h := &helper{dir: *dir}
	if flag.Arg(0) == "version" {
		fmt.Println(version)
		return
	}
	if flag.Arg(0) == "logout" {
		if err := h.logout(*hostname); err != nil {
			log.Fatal(err)
		}
		return
	}
	if flag.NArg() > 0 {
		log.Fatalf("unknown command %q", flag.Arg(0))
	}
	if err := h.run(*hostname, *target); err != nil {
		h.write(Status{State: "error", Error: err.Error()})
		log.Fatal(err)
	}
}

type helper struct {
	dir string
	mu  sync.Mutex
	// enable: Tailscale's "turn on HTTPS" link, asked for once rather than on every poll.
	enable string
}

func (h *helper) server(hostname string) *tsnet.Server {
	return &tsnet.Server{
		Dir:      filepath.Join(h.dir, "tailscale"),
		Hostname: hostname,
		// Tailscale's own engine logs only to this program's log, at most a line at a time.
		Logf: func(string, ...any) {},
		UserLogf: func(format string, a ...any) {
			// The sign-in link goes to status.json, where Tidysum shows it; not every 5 seconds here.
			if strings.Contains(format, "TS_AUTHKEY") {
				return
			}
			log.Printf(format, a...)
		},
	}
}

// write replaces status.json in one step, so a reader never sees half a file.
func (h *helper) write(s Status) {
	h.mu.Lock()
	defer h.mu.Unlock()
	s.Version = version
	s.UpdatedAt = time.Now().UTC()
	b, _ := json.MarshalIndent(s, "", "  ")
	tmp := filepath.Join(h.dir, "status.json.tmp")
	if err := os.WriteFile(tmp, append(b, '\n'), 0o600); err != nil {
		log.Printf("status: %v", err)
		return
	}
	if err := os.Rename(tmp, filepath.Join(h.dir, "status.json")); err != nil {
		log.Printf("status: %v", err)
	}
}

func readSecret(dir string) (string, error) {
	b, err := os.ReadFile(filepath.Join(dir, "secret"))
	if err != nil {
		return "", fmt.Errorf("reading the secret Tidysum made: %w", err)
	}
	s := strings.TrimSpace(string(b))
	if len(s) < 32 {
		return "", errors.New("the secret in " + filepath.Join(dir, "secret") + " is too short")
	}
	return s, nil
}

func (h *helper) run(hostname, target string) error {
	if err := os.MkdirAll(filepath.Join(h.dir, "tailscale"), 0o700); err != nil {
		return err
	}
	secret, err := readSecret(h.dir)
	if err != nil {
		return err
	}
	to, err := url.Parse(target)
	if err != nil || to.Scheme != "http" || !isLoopback(to.Hostname()) {
		return fmt.Errorf("--target must be http on this computer (127.0.0.1), not %q", target)
	}
	h.write(Status{State: "starting"})

	s := h.server(hostname)
	defer s.Close()
	if err := s.Start(); err != nil {
		return err
	}
	lc, err := s.LocalClient()
	if err != nil {
		return err
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	g := &gate{lc: lc, proxy: newProxy(to, secret)}
	var httpOnce, httpsOnce sync.Once
	errc := make(chan error, 2)
	serve := func(ln net.Listener, handler http.Handler) {
		srv := &http.Server{Handler: handler, ReadHeaderTimeout: 30 * time.Second}
		go func() { <-ctx.Done(); srv.Close() }()
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errc <- err
		}
	}

	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for {
		st := h.poll(ctx, s, lc, g)
		if st.State == "running" || st.State == "needs_https" {
			// Port 80 answers from the start: with HTTPS on it sends the phone there, and until
			// then it serves the page itself (the link is still encrypted end to end by WireGuard).
			httpOnce.Do(func() {
				ln, err := s.Listen("tcp", ":80")
				if err != nil {
					errc <- err
					return
				}
				go serve(ln, g.plain())
			})
		}
		if st.State == "running" {
			httpsOnce.Do(func() {
				ln, err := s.ListenTLS("tcp", ":443")
				if err != nil {
					errc <- err
					return
				}
				go serve(ln, g)
			})
		}
		select {
		case <-ctx.Done():
			h.write(Status{State: "stopped"})
			return nil
		case err := <-errc:
			return err
		case <-tick.C:
		}
	}
}

// poll reads Tailscale's state, records it in status.json, and keeps the gate's owner current.
func (h *helper) poll(ctx context.Context, s *tsnet.Server, lc *local.Client, g *gate) Status {
	qctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	st, err := lc.StatusWithoutPeers(qctx)
	if err != nil {
		out := Status{State: "starting", Error: err.Error()}
		h.write(out)
		return out
	}
	out := Status{}
	switch st.BackendState {
	case ipn.NeedsLogin.String(), ipn.NoState.String():
		out.State = "needs_login"
		out.AuthURL = st.AuthURL
		g.setOwner(0, "", "")
	case ipn.Running.String():
		out.State = "running"
	default:
		out.State = "starting"
	}
	if st.Self != nil && out.State == "running" {
		out.DNSName = strings.TrimSuffix(st.Self.DNSName, ".")
		if u, ok := st.User[st.Self.UserID]; ok {
			out.Owner = u.LoginName
		}
		if st.Self.KeyExpiry != nil {
			out.KeyExpiry = st.Self.KeyExpiry.UTC().Format(time.RFC3339)
		}
		g.setOwner(st.Self.UserID, out.Owner, out.DNSName)
		if len(st.CertDomains) == 0 || st.CurrentTailnet == nil || !st.CurrentTailnet.MagicDNSEnabled {
			out.State = "needs_https"
			if h.enable == "" {
				h.enable = enableURL(qctx, lc)
			}
			out.EnableURL = h.enable
			out.URL = "http://" + out.DNSName
		} else {
			out.URL = "https://" + out.DNSName
		}
	}
	h.write(out)
	return out
}

// enableURL asks Tailscale for its page that turns on HTTPS for the owner's network (the same
// one `tailscale serve` shows). Without one, the owner turns it on in the admin console.
func enableURL(ctx context.Context, lc *local.Client) string {
	r, err := lc.QueryFeature(ctx, "serve")
	if err == nil && r != nil && r.URL != "" {
		return r.URL
	}
	return "https://login.tailscale.com/admin/dns"
}

// tailscaleAPI is the part of Tailscale's local API the gate uses (a fake in tests).
type tailscaleAPI interface {
	WhoIs(ctx context.Context, remoteAddr string) (*apitype.WhoIsResponse, error)
	StatusWithoutPeers(ctx context.Context) (*ipnstate.Status, error)
}

// gate lets in only the owner's own devices, then passes the request to Tidysum.
type gate struct {
	lc    tailscaleAPI
	proxy http.Handler

	mu      sync.RWMutex
	ownerID tailcfg.UserID
	owner   string
	dnsName string
}

func (g *gate) setOwner(id tailcfg.UserID, login, dnsName string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.ownerID, g.owner, g.dnsName = id, login, dnsName
}

func (g *gate) current() (tailcfg.UserID, string) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.ownerID, g.dnsName
}

// allowed: the request comes from a device signed in as the owner, not a shared or tagged one.
func (g *gate) allowed(r *http.Request) bool {
	ownerID, _ := g.current()
	if ownerID == 0 {
		return false
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	who, err := g.lc.WhoIs(ctx, r.RemoteAddr)
	if err != nil || who == nil || who.Node == nil || who.UserProfile == nil {
		return false
	}
	if who.Node.IsTagged() || who.Node.Sharer != 0 {
		return false
	}
	return who.UserProfile.ID == ownerID && who.Node.User == ownerID
}

// blockedPath: what stays on the computer only. The agent endpoint has its own token and is for
// agents on this computer; Plaid's webhooks never come this way.
func blockedPath(p string) bool {
	return p == "/mcp" || strings.HasPrefix(p, "/mcp/") || strings.HasPrefix(p, "/webhooks/")
}

func (g *gate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !g.allowed(r) {
		http.Error(w, "This Tidysum only opens for its owner's own devices.", http.StatusForbidden)
		return
	}
	if blockedPath(r.URL.Path) {
		http.NotFound(w, r)
		return
	}
	g.proxy.ServeHTTP(w, r)
}

// plain serves port 80: a redirect to HTTPS once it's on, the page itself until then.
func (g *gate) plain() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, dnsName := g.current()
		st, err := g.lc.StatusWithoutPeers(r.Context())
		if err == nil && len(st.CertDomains) > 0 && dnsName != "" {
			http.Redirect(w, r, "https://"+dnsName+r.URL.RequestURI(), http.StatusFound)
			return
		}
		g.ServeHTTP(w, r)
	})
}

func newProxy(to *url.URL, secret string) http.Handler {
	return &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(to)
			// Keep the address the phone used: Tidysum checks it against this device's name.
			r.Out.Host = r.In.Host
			r.Out.Header.Del(SecretHeader)
			r.Out.Header.Set(SecretHeader, secret)
			proto := "http"
			if r.In.TLS != nil {
				proto = "https"
			}
			r.Out.Header.Set("X-Forwarded-Proto", proto)
		},
		// Server-sent events and long answers reach the phone as they come.
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("proxy: %v", err)
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusBadGateway)
			io.WriteString(w, "Tidysum isn't answering on the computer right now. Is it running?\n")
		},
	}
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// logout signs this device out of the owner's network and removes it from their device list.
func (h *helper) logout(hostname string) error {
	if _, err := os.Stat(filepath.Join(h.dir, "tailscale")); err != nil {
		return nil
	}
	s := h.server(hostname)
	defer s.Close()
	if err := s.Start(); err != nil {
		return err
	}
	lc, err := s.LocalClient()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// Wait for the backend to know whether it's signed in at all.
	for {
		st, err := lc.StatusWithoutPeers(ctx)
		if err != nil {
			return err
		}
		if st.BackendState == ipn.NeedsLogin.String() {
			return nil
		}
		if st.BackendState == ipn.Running.String() {
			break
		}
		select {
		case <-ctx.Done():
			return errors.New("Tailscale didn't start within 30 seconds; nothing was signed out")
		case <-time.After(500 * time.Millisecond):
		}
	}
	return lc.Logout(ctx)
}
