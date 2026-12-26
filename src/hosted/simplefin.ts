import { SimpleFinClient } from "../simplefin/client.js";

/**
 * SimpleFIN for a shared server (decision 0045). A setup token is a web address the server then
 * calls, so on a server anyone can sign in to it may only be SimpleFIN's own; otherwise a made-up
 * token would have the server call whatever sits beside it.
 */
export const hostedSimpleFin = (fetcher: typeof fetch = fetch) =>
  new SimpleFinClient((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.port || !/(^|\.)simplefin\.org$/.test(url.hostname)) {
      throw new Error("That token isn't from SimpleFIN Bridge.");
    }
    return fetcher(url, { ...init, redirect: "error" });
  });
