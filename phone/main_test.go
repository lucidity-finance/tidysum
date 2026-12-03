package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"tailscale.com/client/tailscale/apitype"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
)

const owner tailcfg.UserID = 7

type fakeTailscale struct {
	who   map[string]*apitype.WhoIsResponse
	certs []string
}

func (f *fakeTailscale) WhoIs(_ context.Context, addr string) (*apitype.WhoIsResponse, error) {
	if w, ok := f.who[addr]; ok {
		return w, nil
	}
	return nil, errors.New("no such peer")
}

func (f *fakeTailscale) StatusWithoutPeers(context.Context) (*ipnstate.Status, error) {
	return &ipnstate.Status{CertDomains: f.certs}, nil
}

func device(user tailcfg.UserID, mutate func(*tailcfg.Node)) *apitype.WhoIsResponse {
	n := &tailcfg.Node{User: user}
	if mutate != nil {
		mutate(n)
	}
	return &apitype.WhoIsResponse{Node: n, UserProfile: &tailcfg.UserProfile{ID: user}}
}

// tidysum stands in for the page on loopback: it echoes what the helper passed on.
func tidysum(t *testing.T) (*url.URL, *http.Request) {
	t.Helper()
	var got http.Request
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = *r.Clone(context.Background())
		w.Write([]byte("page"))
	}))
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	return u, &got
}

func newGate(t *testing.T, f *fakeTailscale) (*gate, *http.Request) {
	to, got := tidysum(t)
	g := &gate{lc: f, proxy: newProxy(to, "s3cret-s3cret-s3cret-s3cret-s3cret")}
	g.setOwner(owner, "owner@example.com", "tidysum.example.ts.net")
	return g, got
}

func get(g http.Handler, from, path string, header http.Header) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", "https://tidysum.example.ts.net"+path, nil)
	r.RemoteAddr = from
	for k, v := range header {
		r.Header[k] = v
	}
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	return w
}

func TestOnlyTheOwnersOwnDevicesGetIn(t *testing.T) {
	f := &fakeTailscale{who: map[string]*apitype.WhoIsResponse{
		"100.64.0.2:5000": device(owner, nil),
		"100.64.0.3:5000": device(8, nil),
		"100.64.0.4:5000": device(owner, func(n *tailcfg.Node) { n.Tags = []string{"tag:server"} }),
		"100.64.0.5:5000": device(owner, func(n *tailcfg.Node) { n.Sharer = 9 }),
	}}
	g, _ := newGate(t, f)
	cases := map[string]int{
		"100.64.0.2:5000": 200, // the owner's phone
		"100.64.0.3:5000": 403, // someone else on the owner's network
		"100.64.0.4:5000": 403, // a tagged server
		"100.64.0.5:5000": 403, // a device shared in from another network
		"100.64.0.9:5000": 403, // unknown to Tailscale
	}
	for from, want := range cases {
		if got := get(g, from, "/", nil).Code; got != want {
			t.Errorf("%s: got %d, want %d", from, got, want)
		}
	}
}

func TestNobodyGetsInBeforeSignIn(t *testing.T) {
	g, _ := newGate(t, &fakeTailscale{who: map[string]*apitype.WhoIsResponse{
		"100.64.0.2:5000": device(owner, nil),
	}})
	g.setOwner(0, "", "")
	if got := get(g, "100.64.0.2:5000", "/", nil).Code; got != 403 {
		t.Fatalf("got %d before sign-in, want 403", got)
	}
}

func TestThePageGetsTheSecretAndTheAddress(t *testing.T) {
	g, got := newGate(t, &fakeTailscale{who: map[string]*apitype.WhoIsResponse{
		"100.64.0.2:5000": device(owner, nil),
	}})
	// A forged header from the phone is replaced, never passed on.
	w := get(g, "100.64.0.2:5000", "/api/items", http.Header{SecretHeader: {"forged"}})
	if w.Code != 200 || w.Body.String() != "page" {
		t.Fatalf("got %d %q", w.Code, w.Body.String())
	}
	if v := got.Header.Values(SecretHeader); len(v) != 1 || v[0] != "s3cret-s3cret-s3cret-s3cret-s3cret" {
		t.Errorf("secret header %q", v)
	}
	if got.Host != "tidysum.example.ts.net" {
		t.Errorf("host %q, want the phone's address", got.Host)
	}
}

func TestTheAgentEndpointAndWebhooksStayOnTheComputer(t *testing.T) {
	g, _ := newGate(t, &fakeTailscale{who: map[string]*apitype.WhoIsResponse{
		"100.64.0.2:5000": device(owner, nil),
	}})
	for _, p := range []string{"/mcp", "/mcp/x", "/webhooks/plaid"} {
		if got := get(g, "100.64.0.2:5000", p, nil).Code; got != 404 {
			t.Errorf("%s: got %d, want 404", p, got)
		}
	}
}

func TestPlainHTTPMovesToHTTPSOnceItsOn(t *testing.T) {
	f := &fakeTailscale{who: map[string]*apitype.WhoIsResponse{"100.64.0.2:5000": device(owner, nil)}}
	g, _ := newGate(t, f)
	if got := get(g.plain(), "100.64.0.2:5000", "/#cash", nil).Code; got != 200 {
		t.Fatalf("before HTTPS: got %d, want the page", got)
	}
	f.certs = []string{"tidysum.example.ts.net"}
	w := get(g.plain(), "100.64.0.2:5000", "/x?y=1", nil)
	if w.Code != 302 || w.Header().Get("Location") != "https://tidysum.example.ts.net/x?y=1" {
		t.Fatalf("got %d to %q", w.Code, w.Header().Get("Location"))
	}
}

func TestTargetMustBeThisComputer(t *testing.T) {
	for host, want := range map[string]bool{"127.0.0.1": true, "::1": true, "localhost": true, "10.0.0.2": false, "example.com": false} {
		if isLoopback(host) != want {
			t.Errorf("%s: want %v", host, want)
		}
	}
}
