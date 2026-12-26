---
title: SSR & HTTP
description: An HTTP timeline for SSR and client calls, fault injection, hydration stats and the TransferState payload.
---

<ngmd-hero title="SSR & HTTP" gradient>
  Every HttpClient call made while rendering on the server and in the browser. Fault injection, hydration stats and the TransferState payload, in one tab.
</ngmd-hero>

# SSR & HTTP

The SSR & HTTP tab shows the HTTP calls your app makes during server rendering and in the browser. It also shows the hydration result and the TransferState payload, and it can inject faults into requests. Pick the page at the top. The tab shows that page's data.

<ngmd-image src="/images/panel/ssr-http.png" alt="The SSR & HTTP tab with the server render of the HTTP example selected: the SSR requests table with status, render mode, render time and server calls, and the start of the details for that request"></ngmd-image>

## Setup

The timeline and fault rules need the interceptor. The hydration warnings need the provider. Add both to the app config, with `withPangular()` before your own interceptors:

```ts {9-10}
// src/app/app.config.ts
import {ApplicationConfig} from '@angular/core';
import {provideHttpClient, withFetch, withInterceptors} from '@angular/common/http';
import {providePangularHttp, withPangular} from '@pangular-inspector/devtools/http';
import {authInterceptor} from './auth.interceptor';

export const appConfig: ApplicationConfig = {
  providers: [
    provideHttpClient(withFetch(), withPangular(), withInterceptors([authInterceptor])),
    providePangularHttp(),
  ],
};
```

<ngmd-callout type="warning" title="withPangular() first">
  Put <code>withPangular()</code> before your own interceptors. Then it records requests as the app makes them, and fault rules apply before anything else. The full setup is in the <a href="../guides/ssr-http.md">SSR & HTTP guide</a>.
</ngmd-callout>

SSR must run in the same Node process as the devtools server, such as the Express server with the hub mounted, or the Vite dev server with the plugin. The [overlay](../getting-started/overlay.md) must be loaded, because client calls, hydration and the payload reach the tab through it.

To trace each server render, add `ssrMiddleware` after the hub and before the Angular handler:

```ts {7}
// src/server.ts
const devtools = initPangularHub({
  ws: {sidecar: true},
});
app.use(devtools.nodeMiddleware);
// ... your API routes and static files
app.use(devtools.ssrMiddleware);
```

If the server uses `compression()`, mount `ssrMiddleware` after it. Mounted the other way round, the body is already compressed when `ssrMiddleware` sees it, so the render mode can't be read and **Edit TransferState** can't apply. The request detail then says so.

If your server takes web-standard handlers, as Hono, h3 and Nitro do, wrap the Angular handler with `withPangularSsr()` from `@pangular-inspector/devtools/ssr` instead. It records the same data. For Fastify and Analog, the same entry point has a Node tracer. See [Trace SSR renders](../getting-started/other-servers.md#trace-ssr-renders) and [Trace server renders](../getting-started/vite.md#trace-server-renders).

### Transfer cache options

`withPangular()` takes the same options as `withHttpTransferCacheOptions()` under `transferCache`. It passes them to the transfer cache that `provideClientHydration()` sets up, whatever order the providers come in, and the tab uses them to explain each [transfer cache outcome](#transfer-cache-outcome):

```ts {9,12}
// src/app/app.config.ts
import {ApplicationConfig} from '@angular/core';
import {provideHttpClient, withFetch} from '@angular/common/http';
import {provideClientHydration} from '@angular/platform-browser';
import {providePangularHttp, withPangular} from '@pangular-inspector/devtools/http';

export const appConfig: ApplicationConfig = {
  providers: [
    provideClientHydration(),
    provideHttpClient(
      withFetch(),
      withPangular({transferCache: {includePostRequests: true, includeHeaders: ['etag']}}),
    ),
    providePangularHttp(),
  ],
};
```

Use it in place of `withHttpTransferCacheOptions()`, not next to it. Without `provideClientHydration()` there is no transfer cache, so the options do nothing and a development build logs a warning. In production builds `withPangular()` still passes the options to the cache, so the app caches the same way in development and production.

## What it shows

### SSR requests

Each document request that `ssrMiddleware` or `withPangularSsr()` traced, newest first. A request is traced when it is a `GET` or `HEAD` that accepts `text/html`, and the answer is HTML or a redirect. Each row shows:

| Column       | Value                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------- |
| Request      | The method and URL.                                                                                           |
| Status       | The status sent to the browser.                                                                               |
| Render mode  | What the response was. See [Render modes](#render-modes).                                                     |
| Render       | Time from the request arriving to the status and headers being sent.                                          |
| Server calls | How many `HttpClient` calls the render made, and their total time.                                            |
| Notes        | **this page** on the request that served the selected page, and **aborted** when the connection closed early. |

The request that served the selected page opens on its own. Click another row to open it. The detail lists the request id, the total time, the bytes sent, the browser page that loaded the response, the router during the render, and each server call. **Fetched again in the browser** lists calls that ran on the server and then again after hydration, instead of reading the transfer cache, each with the reason.

The middleware gives each request an id. The id reaches the render in the `x-pangular-ssr-id` request header, so the interceptor tags each server call with it. It goes back to the browser in a `Server-Timing` header (`pangular;desc="<id>"`, `render;dur=...`, `fetch;dur=...`, and `guards;dur=...` and `resolve;dur=...` when the router ran them), so the overlay links the page to the render, and the browser's own Network panel shows the same times. Each server HttpClient call also gets its own entry, `fetch-1;desc="GET /api/products";dur=12` and so on, so the **Timing** tab of the document request in Chrome lists the calls one by one. The description is the method and the masked path, without the origin or the query, which can carry secrets. The first 20 calls of a render get an entry; the `fetch` total still counts them all.

A render without the `REQUEST` token from `@angular/core`, as in Analog, has no header to read. The tracer keeps the id in the request's async context instead (Node's `AsyncLocalStorage`), so each server call is linked to the request it ran under, even when several renders run at the same time. The calls of a render that is not traced are not linked to any request. A traced request with no activity for five minutes no longer counts as in flight. See [Trace server renders](../getting-started/vite.md#trace-server-renders).

#### Render modes

The tab reads the render mode from the HTML first, then from the status:

| Render mode      | When                                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Server**       | The HTML has `ng-server-context="ssr"` (`ssr-analog` in Analog), whatever the status. A not-found page Angular rendered with status 404 counts as Server. |
| **Prerender**    | The HTML has `ng-server-context="ssg"`.                                                                                                                   |
| **Client**       | The engine sent the `index.csr.html` shell, an empty root element and the app's module script, for a `RenderMode.Client` route.                           |
| **Redirect**     | A 3xx with no page, from `redirectTo` in the routes or a guard that returned a `UrlTree` during the render.                                               |
| **Not rendered** | A status of 400 or more with no Angular markup. Angular gave up, for example because a guard rejected, and the server sent its own page.                  |
| **Unknown**      | None of the above.                                                                                                                                        |

A redirect or a rejected guard can still have run the router on the server. **Router during the render** shows what it did.

#### Router during the render

Up to five navigations the router ran while rendering. Most renders have one, plus one for each redirect. It shows the URL and outcome, the time spent in guards and whether they passed, redirected or rejected, the time spent in resolvers, the total, and the redirect or cancel reason. The times cover each phase as a whole, not each guard. This part needs `providePangularHttp()` in the app config.

To see it in the demo app, load `/examples/ssr/product/3` with a full page load. Its guard calls an access API and its resolver loads the product from a slow API. Product 2 is sold out, so its guard redirects, and product 9 is unknown, so its guard rejects the navigation.

#### Transfer cache outcome

Each server call is marked **cached** when Angular's transfer cache stored its response for hydration, or **not cached** with the first reason that applies:

| Reason                 | When                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `transferCache: false` | The request opts out.                                                                                                    |
| POST                   | A POST, unless `includePostRequests` is set or the request sets `transferCache`.                                         |
| Method                 | Any method other than GET, HEAD and POST.                                                                                |
| Auth headers           | The request sends `Authorization`, `Proxy-Authorization` or `Cookie`.                                                    |
| Credentials            | `withCredentials`, or `credentials` set to `include` or `same-origin`.                                                   |
| Request cache          | The request has `Cache-Control` `no-store`, `no-cache` or `private`, or `cache` set to `no-store` or `no-cache`.         |
| Failed response        | The call failed. Errors are never stored.                                                                                |
| Response cache         | The response has `Cache-Control` `no-store`, `no-cache` or `private`.                                                    |
| Set-Cookie             | The response sets a cookie.                                                                                              |
| Fault rule             | A fault rule answered on the server, before the transfer cache ran.                                                      |
| Filter                 | The `filter` passed to `withPangular({transferCache})` returned `false`.                                                 |
| Cache off or filter    | None of the above. The transfer cache is off, or `filter` or another `withHttpTransferCacheOptions` setting left it out. |

The tab checks the TransferState after each server response, so **cached** is what Angular stored. The reason is worked out from the request and the response, in the order Angular checks them. It uses the options passed to `withPangular({transferCache})`, or Angular's defaults without them. Options set only with `withHttpTransferCacheOptions()` can't be read, so their effect shows as **Cache off or filter**. To get exact reasons, pass the options to `withPangular()` instead. See [Transfer cache options](#transfer-cache-options).

### HTTP timeline

Every `HttpClient` request, tagged **SSR** or **Client**, and the page's own `fetch()` calls. Each row shows the method, the URL, the page that made it, the status, the time, and notes:

- **fetch()**: the page called `fetch()` itself, not through `HttpClient`, for example a library or a plain `await fetch(...)`. See [Native fetch calls](#native-fetch-calls).
- **transfer cache**: the TransferState cache answered it. Only client requests get it, because the server never reads the cache; a server call shows its [transfer cache outcome](#transfer-cache-outcome) instead. A client request counts as a hit only when its method, response type, URL, body and params match the entry Angular stored, and Angular would cache it: no `transferCache: false`, and by default no auth headers, credentials or no-cache request. `withPangular({transferCache})` changes those defaults with `includeRequestsWithAuthHeaders`, `includeRequestsWithCredentials` and `includeNonCacheableRequests`; see [Transfer cache options](#transfer-cache-options).
- **delayed N ms**: a fault rule held it back.
- **mocked**: a fault rule answered it with a status below 400.
- **faulted**: a fault rule failed it with a status of 400 or more, or with a network error (status 0, shown as **ERR**).
- **rule**: the pattern of the fault rule that matched it.
- **likely httpResource()**, **likely resource()** or **likely @defer**: the Angular API that most likely started the call. See [Call origin](#call-origin).

A request that was unsubscribed before its response, for example by `switchMap`, a route change or a destroyed component, shows **cancelled** as its status. **ERR** marks a request that failed without a status, such as when the browser is offline or CORS blocks it.

Above the table, these filters narrow the timeline. They combine, and the count next to them shows how many calls are visible, for example **12 of 200**. The count shows once the timeline has a call.

| Filter          | What it keeps                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| **Filter**      | Calls whose method or URL contains the text, ignoring case. `post /api` matches both. `Escape` clears it. |
| **Side**        | **All sides**, **SSR** or **Client** calls.                                                               |
| **Failed only** | Calls with a status of 400 or more, **ERR** or **cancelled**.                                             |

If nothing matches, **Clear filters** resets all three. While the filters hide the call that is open in the preview, the preview hides too, and it comes back when the call is visible again.

The **Method**, **URL**, **Status** and **Time** headers sort the table. The first click sorts ascending, the second descending, and the third goes back to newest first. The sorted header carries `aria-sort`. Calls without a status (**ERR** and **cancelled**) stay last in both directions.

Under the filters, **Pause** holds the timeline as it is while the app keeps making calls. A pill counts the calls that arrived since, such as **3 new**. Press **Pause** again to show them. A pause lasts across a switch to another page. With **Follow newest** checked, the table scrolls back to the newest call each time one arrives, while it is sorted newest first. The panel remembers **Follow newest** in `localStorage`.

**Table** and **Waterfall** above the timeline switch its view. **Table** lists every call. **Waterfall** shows the page's client calls grouped by navigation, newest first. A navigation starts each time the page URL a call was made on changes. Each row has the method and path, a bar that starts at the call's offset in its navigation and spans its duration, and the status, offset and duration, such as `503 · +10 ms · 8 ms`. The status reads `ERR` for a network error, `cancelled` for a cancelled call, and adds `cache` for a transfer cache hit; failed calls and cache hits get a tinted label. The bar is the accent color for a network call, green for a transfer cache hit, red for a failed call and gray for a cancelled one. The count above the view reads how many client calls the waterfall shows out of all calls, such as **3 client calls of 7**. The rows are one `Tab` stop, and the arrow keys, `Home` and `End` move between them. The filters apply to both views, and the waterfall leaves out SSR calls. Click a row to open the same preview as in the table.

Click a row for a response preview. The preview opens under the timeline and takes focus. A JSON body is indented by 2 spaces. Other text, and a body clipped at 2000 characters, shows as recorded. The preview is redacted before it reaches the panel, so masked values stay masked. Under the body, **Request headers** and **Response headers** list the call's headers. Request headers are the ones the call had when it reached `withPangular()`, so headers that later interceptors add are not in the list. Response headers are the ones the app could read; a cross-origin response shows only the headers CORS exposes. `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie` are always masked, whatever `redaction.unmask` says. Names that look secret or match `redaction.secretNames`, and JWTs and bearer tokens in any value, are masked too. The interceptor keeps only a reference to the headers Angular already built. The overlay reads and masks them when it sends the call, so a page without the devtools copies nothing. **Copy** puts the shown preview on the clipboard. **Copy as fetch** and **Copy as cURL** put the call on the clipboard as a `fetch()` statement or a `curl` command, with its method, URL and request headers. They are built from the masked copy the panel holds, so `[redacted]` stays where a secret was, and a comment at the top says to fill those values in. Request bodies are not recorded, so a `POST`, `PUT`, `PATCH` or `DELETE` gets a comment that says so. Relative client URLs get the panel's origin, as in **Export HAR**. The panel only copies text: it never sends the request. **Mock this request** fills in the [fault rule form](#fault-injection) from the call. A native `fetch()` call has no such button, since it skips the `HttpClient` interceptor that applies the rules. **Close** or `Escape` returns focus to the row. A long timeline scrolls inside its own box. The open call is remembered per browser tab, so switching tabs or reloading the panel opens it again on the default page. Picking another page in the page selector closes it. The timeline shows the page's client calls and the SSR calls made while rendering its first URL. **Clear timeline** empties it.

**Export HAR** saves the timeline as a HAR 1.2 file, named after the page path, such as `pangular-shop.har`. It holds the SSR request that served the page, with its kept response headers such as `Server-Timing`, then the server and client calls, oldest first, each with its method, URL, status, time, headers and response preview. Notes such as transfer cache, mocked, failed by a fault rule or cancelled go in each entry's `comment`. The file is written from the masked copy the panel holds, so secrets stay `[redacted]`. Request bodies are not recorded, and response bodies are the previews, clipped at 2000 characters. Relative client URLs get the panel's origin, which is the app's when the app's dev server serves the panel; in the Chrome extension they stay relative. Open the file in Chrome's Network panel, or attach it to a bug report.

### Call origin

The interceptor reads the call stack when a request reaches it and looks for Angular's own frames:

| Tag                       | Frames it looks for                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **likely httpResource()** | `HttpResourceImpl`, the class behind `httpResource()`.                                                                 |
| **likely resource()**     | `loadEffect` of a plain resource: a `resource()` loader or an `rxResource()` stream that calls HttpClient.             |
| **likely @defer**         | `applyDeferBlockState` or `renderDeferBlockState`: the call started while the content of a `@defer` block was created. |

It is a guess, so the tag says **likely**. It needs readable function names, which development builds keep. A loader that awaits something before it calls HttpClient can lose the resource frames, and a deferred component that fetches in `ngOnInit` rather than in its constructor or a field runs after the block rendered, so it gets no **@defer** tag. A call with none of these frames gets no tag. Agents see the same guess in `list-http-calls` flags, and **Export HAR** writes it into each entry's comment.

### HTTP lint

Checks the selected page's client calls for requests that cost time. Transfer cache hits, mocked and cancelled calls are left out.

| Finding                  | When                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| **Duplicate**            | A GET to the same URL ran again within 2000 ms on the same page URL.                                       |
| **Waterfall**            | 3 or more calls ran one after another: each started within 50 ms after the previous one ended.             |
| **Repeated server call** | A call the server made while rendering the page ran again in the browser, so the transfer cache missed it. |

Each finding says what happened, how many milliseconds it costs where that can be told, and what to try, such as sharing one request or starting the calls together with `forkJoin`. A waterfall can be on purpose, when a call needs the response before it. **Show first call** opens the first call of the finding in the timeline preview. A screen reader names the button after its finding, such as "Show first call of: 3 calls ran one after another, …". The `lint-http` agent tool runs the same checks, and the [Audit](./audit.md) and the `snapshot` agent tool include their findings.

### Native fetch calls

The overlay also records the page's own `fetch()` calls, marked **fetch()** in the timeline and `native fetch` in `list-http-calls`. It wraps `window.fetch` once and only looks: the app gets the original response, and the body is never read, so these calls have no response preview. Their headers are captured and masked like those of `HttpClient` calls. `providePangularHttp()` starts recording at bootstrap; without it, recording starts when the overlay connects, so calls made before then are missing.

An `HttpClient` request on `withFetch()` that `withPangular()` records is listed once, as an `HttpClient` call: while it is in flight, a `fetch()` with the same method and URL is taken as Angular's own. A plain `fetch()` to that URL at the same moment is left out too. Calls to the devtools' own paths (`/__devframes/`) and Vite's module requests are never recorded. Fault rules and SSR overrides don't apply to native calls, and they are never listed under **Fetched again in the browser**, since they don't read the transfer cache. The server's own `fetch()` calls during a render are not recorded.

### Fault injection

Add a rule with these fields:

- **URL pattern**: a substring, or a glob where `*` matches anything. `/api/*` matches both relative and absolute URLs. The pattern can match anywhere in the URL, so `/api` also matches `/apiv2` and `/search?next=/api`. Start it with `^` to anchor it at the start of the path: `^/api/` matches `/api/heroes` and `http://localhost:4000/api/heroes`, but not `/v1/api/heroes`.
  Under the field, a live count says how many of the timeline's calls the pattern matches with the current **Method** and **Apply on**, such as **Matches 3 of the 12 recorded calls**. It counts the calls the timeline holds for the selected page and the server render that served it. Recorded URLs are masked, so a pattern that names a secret query value can match fewer calls here than it does live.
- **Method**: any, or one method.
- **Apply on**: SSR + client, SSR only, or client only.
- **Status**: **None**, or a status from the list. The list has **0 Network error (offline)**, the standard 2xx to 5xx statuses, plus `499` (nginx) and `520` to `524` (Cloudflare). Type the code, for example `503`, to jump to it.
- **Delay (ms)** up to 10000, and an optional JSON body.
- **Chance (%)**: optional, a whole percent from 1 to 99. The rule then applies to that share of matching requests, picked at random per request, and the others go on to the next rule. Empty applies it to every request.

A status of 400 or more fails the request with an `HttpErrorResponse`. Status 0 fails it the way a dropped connection does: an `HttpErrorResponse` with status 0, `Unknown Error` and a `ProgressEvent` as its `error`, and no body. Another status returns the body as a mocked response. A body with the status on **None** returns it with status 200. A stored rule with a status outside the list loses that status, and is dropped when nothing else is left to change. A rule with only a delay passes the request through, later. A rule needs a status, a delay or a body, so **Add rule** stays off until it has one. The form clears after each added rule. The first enabled rule that matches wins. After **Remove**, focus moves to the next rule's **Remove** button, the previous one when the last rule went, or the **Rules** heading when none are left. **SSR overrides** work the same way.

Three presets above the form add ready-made rules for every browser request (pattern `*`, client only):

| Preset      | The rule it adds                                                   |
| ----------- | ------------------------------------------------------------------ |
| **Offline** | Status 0: every request fails with a network error.                |
| **Slow 3G** | A 2000 ms delay before every request is sent.                      |
| **Flaky**   | Status 503 with a 30% chance, so about one request in three fails. |

They are plain rules, so they show in **Rules**, toggle and remove like any other. Rules added before them match first, so a specific mock still wins. SSR calls are left alone.

To start from a call you already made, open it in the timeline and click **Mock this request**. The form gets the call's method and its path and query as the URL pattern, without the origin, so the rule matches the client and SSR URLs. A relative URL such as `api/heroes` stays as the app wrote it. A redacted value in the URL becomes `*`. When the preview is complete JSON, it becomes the body, with redacted values still masked. Focus moves to **URL pattern**. Nothing is saved until you click **Add rule**, so check the body and pick a status first.

The body follows the request's `responseType`. A `json` request gets the parsed JSON (or the raw string when it does not parse) with `content-type: application/json`. A `text` request gets the string with `text/plain`. A `blob` request gets a `Blob`, and an `arraybuffer` request an `ArrayBuffer`, both with `application/octet-stream`. The same value is the `error` of an injected failure.

### SSR overrides

Development-only changes to what the server sends for matching pages. Each one applies from the next full page load. The request that got one is marked **overridden**, and its detail lists **Overrides from the panel** with what each one did. They need `ssrMiddleware` and the `actions.http` write action, and they live in the memory of the server process, so a restart clears them. The page pattern matches the page path and query like a fault rule's [URL pattern](#fault-injection), and a leading `^` anchors it at the start of the path.

| Override                | What it does                                                                                                        | Needs                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **Render error**        | Throws while the server renders a matching page, so you see what users get, such as a 500 page from your server.    | `providePangularHttp()`, and a page the engine renders. |
| **Force Client render** | Serves `index.csr.html` instead of rendering, as `RenderMode.Client` would, without editing `app.routes.server.ts`. | `browserDistFolder` in `initPangularHub()`.             |
| **Edit TransferState**  | Sets an entry of the `{APP_ID}-state` script to a JSON value, or removes it, before the HTML is sent.               | A page that has a TransferState script.                 |

Override HTTP calls the server makes with [Fault injection](#fault-injection) instead, on **SSR only**.

To edit an entry without typing its key, open it in **TransferState payload** and click **Edit in SSR overrides**. The form switches to **Edit TransferState entry** with the key, and the page path as the pattern, filled in. Focus moves to **New JSON value**. On the site root the pattern stays empty and gets focus instead, because `/` would match every page. The value starts empty because the panel only has a redacted copy of the entry. Type the full JSON the server should send, since an empty value removes the entry. HttpClient entries hold `b` (body), `s` (status), `st` (status text), `u` (URL) and `rt` (response type), so a changed body keeps the other fields.

The Prerender fallback mode can't be forced. The engine reads render modes from your server bundle, which the devtools can't change.

### Hydration

- Whether hydration is on.
- **App stable after**: the time from navigation start until the app first became stable, which is when hydration is done. It needs `providePangularHttp()`.
- Hydrated components and nodes, skipped components, and incremental defer blocks. When a `@defer (hydrate on interaction)` or `(hydrate on hover)` block hydrates, the tab counts its nodes again right away. Blocks with other hydrate triggers show up with the next update.
- DOM nodes hydrated and skipped, and `ngSkipHydration` hosts.
- Mismatched components, with the expected and actual DOM. A mismatch is named by its component class, such as `ProductCard`, or by the node name (`app-card`, `#text`) when the node hosts no component.
- The hydration warnings (NG05xx) Angular logged in the browser.

### TransferState payload

Each entry in the page's `{APP_ID}-state` script, with its size. Above the entries:

- The payload size against a 100 KB budget. Over it, a warning says that the payload is inlined in the HTML and delays the first render.
- **Largest entries**: the five biggest entries, by request URL or key, each with its size, its share of the payload and a bar of that share.
- **Same URL stored more than once**: HttpClient entries that cached one URL under several keys, because their headers, params or body differ, with the key count and total size. Check whether one request could serve them all.

These views read what the page reported. **Refetch** renders the page's URL again on the server, with the tab's cookies, and shows the payload the server sends now, without reloading the tab. It needs the `actions.http` write action. The refetched payload is marked **Refetched** until the tab reloads, and hydration stats keep reading the payload the tab was served with. The tab decodes HttpClient and Analog cache entries to status, URL and body. It labels `__nghData__` and `__nghDeferData__` as hydration annotations, and Analog server function results seeded during server rendering by function name.

Open an entry to see its cache key, even when the row shows the request URL. **Copy** puts the key on the clipboard. If the `actions.http` write action is on, **Edit in SSR overrides** opens the [SSR overrides](#ssr-overrides) form for that key. The button is hidden for keys longer than 200 characters, the most an override keeps, and for keys with spaces at either end, which an override would trim.

## Where the data comes from

<ngmd-card-grid columns="3">
  <ngmd-card icon="terminal" title="Server">
    The interceptor on the server hands SSR calls to the devtools through the shared Node process.
  </ngmd-card>
  <ngmd-card icon="zap" title="Browser">
    The overlay reports client calls, hydration stats and the payload.
  </ngmd-card>
  <ngmd-card icon="settings" title="Rules">
    Fault rules live on the devtools server, which sends them to every page.
  </ngmd-card>
</ngmd-card-grid>

### What each part needs

| Part                  | Needs                                                                                                                      |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| SSR requests          | `ssrMiddleware` or `withPangularSsr()`, plus `withPangular()` for the server calls and the overlay for the linked page.    |
| Router timings        | `ssrMiddleware` and `providePangularHttp()`.                                                                               |
| HTTP timeline         | `withPangular()` and the overlay. Native `fetch()` calls need the overlay only, or `providePangularHttp()` from bootstrap. |
| Fault injection       | `withPangular()`.                                                                                                          |
| Hydration stats       | The overlay.                                                                                                               |
| Hydration warnings    | `providePangularHttp()`.                                                                                                   |
| App stable after      | `providePangularHttp()`.                                                                                                   |
| SSR overrides         | `ssrMiddleware` and `actions.http`. See [SSR overrides](#ssr-overrides) for each kind.                                     |
| TransferState payload | The overlay, on a server-rendered page.                                                                                    |

### Development builds

The interceptor works in development builds only. In production it passes requests through untouched.

## How to use it

### Test an error state

<ngmd-workflow>
  <ngmd-step title="Add a rule">
    Enter the URL pattern, pick <strong>Client only</strong>, and pick <strong>500 Internal Server Error</strong> as the status. Click <strong>Add rule</strong>.
  </ngmd-step>
  <ngmd-step title="Use the page">
    Trigger the request. The row is marked <strong>faulted</strong>.
  </ngmd-step>
  <ngmd-step title="Check the UI">
    Your error handling runs against a real <code>HttpErrorResponse</code>.
  </ngmd-step>
  <ngmd-step title="Remove the rule">
    Click <strong>Remove</strong> when you are done.
  </ngmd-step>
</ngmd-workflow>

### Test a slow API

<ngmd-workflow>
  <ngmd-step title="Add a delay-only rule">
    Enter the URL pattern, leave the status on <strong>None</strong> and the body empty, and set a delay, for example 3000 ms. Click <strong>Add rule</strong>.
  </ngmd-step>
  <ngmd-step title="Watch the loading state">
    The request still reaches the API, only later. Its row is marked <strong>delayed 3000 ms</strong>.
  </ngmd-step>
</ngmd-workflow>

### Check that TransferState works

<ngmd-workflow>
  <ngmd-step title="Load a server-rendered page">
    Use a route with <code>RenderMode.Server</code>.
  </ngmd-step>
  <ngmd-step title="Read the timeline">
    Each GET should show an SSR row, and a Client row marked <strong>transfer cache</strong>.
  </ngmd-step>
  <ngmd-step title="Read the payload">
    The matching entry should appear in <strong>TransferState payload</strong>.
  </ngmd-step>
</ngmd-workflow>

### Find calls the transfer cache missed

<ngmd-workflow>
  <ngmd-step title="Add the middleware">
    Add <code>app.use(devtools.ssrMiddleware)</code> before the Angular handler in <code>server.ts</code>.
  </ngmd-step>
  <ngmd-step title="Load a server-rendered page">
    Use a route with <code>RenderMode.Server</code>. Its request opens in <strong>SSR requests</strong>, marked <strong>this page</strong>.
  </ngmd-step>
  <ngmd-step title="Read the detail">
    Calls under <strong>Fetched again in the browser</strong> ran twice. Each one says why the transfer cache left it out, such as a POST or <code>transferCache: false</code>.
  </ngmd-step>
</ngmd-workflow>

## Agent tools

| Tool                              | What it answers                                                                                                                                                                                                                                                                                                               | Arguments                                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `pangular:list-ssr-requests`      | Recent traced SSR requests: id, URL, status, render mode, render time, server calls, and whether a connected page loaded the response.                                                                                                                                                                                        | `limit`                                                                                         |
| `pangular:explain-ssr-request`    | One request end to end: timings, kept response headers, the router's guard and resolver times, each server call with its transfer cache outcome, then the browser page with its hydration result and the calls the browser made again.                                                                                        | `id`, `url`                                                                                     |
| `pangular:list-http-calls`        | The app's HttpClient calls, newest first: side (SSR or client), method, URL, status, duration, and flags for mocked, faulted, cancelled, redirected, transfer cache hit, the matched rule and the likely [call origin](#call-origin). With `view: "waterfall"`, one tab's client calls as a waterfall, grouped by navigation. | `page`, `url`, `failed`, `limit`, `preview`, `headers`, `view`                                  |
| `pangular:lint-http`              | The [HTTP lint](#http-lint) of one tab: duplicate GETs, waterfalls and server calls the browser made again, with call ids and a fix.                                                                                                                                                                                          | `page`                                                                                          |
| `pangular:list-http-rules`        | The [fault rules](#fault-injection) in match order: id, on or off, method, URL pattern, where it applies and its effect.                                                                                                                                                                                                      | none                                                                                            |
| `pangular:set-http-rule`          | Adds a fault rule, or replaces the rule with `id`. Checks the input like the form does. `preset` adds the Offline, Slow 3G or Flaky rules instead.                                                                                                                                                                            | `pattern`, `id`, `method`, `target`, `status`, `delayMs`, `body`, `chance`, `enabled`, `preset` |
| `pangular:remove-http-rule`       | Removes the fault rule with `id`.                                                                                                                                                                                                                                                                                             | `id`                                                                                            |
| `pangular:inspect-transfer-state` | The [TransferState payload](#transferstate-payload) of a page: each key with its kind and size, or one key's value.                                                                                                                                                                                                           | `page`, `key`, `search`, `limit`                                                                |
| `pangular:refetch-transfer-state` | Does what **Refetch** does: renders the page's URL again on the server and replaces the payload this tab shows.                                                                                                                                                                                                               | `page`                                                                                          |
| `pangular:list-ssr-overrides`     | The [SSR overrides](#ssr-overrides): id, on or off, kind, page pattern and effect.                                                                                                                                                                                                                                            | none                                                                                            |
| `pangular:set-ssr-override`       | Adds an override, or replaces the one with `id`. Checks the input like the form does.                                                                                                                                                                                                                                         | `kind`, `pattern`, `id`, `message`, `key`, `value`, `enabled`                                   |
| `pangular:remove-ssr-override`    | Removes the override with `id`.                                                                                                                                                                                                                                                                                               | `id`                                                                                            |

`set-http-rule` and `remove-http-rule` change the same rules as this tab, so the rule list in this tab updates as an agent edits it. `set-ssr-override` and `remove-ssr-override` do the same for the SSR overrides. These four and `refetch-transfer-state` need `actions.http`. See [Fault rules](../agents/tools.md#fault-rules) and [TransferState and SSR overrides](../agents/tools.md#transferstate-and-ssr-overrides).

For the rest of this tab, agents read the `pangular:http` key with the `devframe_state_read` tool. See [Resources](../agents/resources.md).

Two router tools cover related ground:

| Tool                          | What it does                                                  |
| ----------------------------- | ------------------------------------------------------------- |
| `pangular:scan-render-mode`   | Which render mode a URL gets, from `*.routes.server.ts`.      |
| `pangular:explain-navigation` | Each navigation's story, including the HTTP requests it made. |

## Limits and gotchas

<ngmd-callout type="warning" title="Only secrets that match a rule are redacted">
  Request URLs, page URLs, error messages, response previews, headers and TransferState entries are redacted on the devtools server: secret-looking keys, JWTs, bearer tokens and secret query values. Other values are shown as they are, so don't expose the dev server beyond localhost. See <a href="../security.md">Security</a>.
</ngmd-callout>

### Static files are not traced

Prerendered pages that `express.static` serves as files never reach the Angular handler, so they have no SSR request. Pages that the engine serves from its prerender output are traced with the **Prerender** render mode.

The middleware records a request only while the `http` inspector is on. When it is off, `ssrMiddleware` passes every request through untouched and adds no header, and `withPangularSsr()` calls the handler directly.

### Prerendered routes make no requests

Routes prerendered at build time make no requests at runtime and ignore SSR rules. For pages you want to test this way, use `RenderMode.Server` in `app.routes.server.ts`.

### SSR mocks are not transferred

The devtools don't write SSR mocks to TransferState, so the browser requests the URL again. To mock both, apply the rule on **SSR + client**.

### When rules apply

Client rules apply right away. SSR rules apply from the next page load, so the panel asks for a reload only when a rule applies on SSR. The page also keeps client rules in `sessionStorage`, so they apply on reload before the overlay connects. Rules live in the memory of the server process. They survive a Vite restart in the same process, such as after a config edit, and the **SSR & HTTP** tab keeps showing them. A new process starts with none.

If the `http` inspector or `actions.http` is off, the server clears its rules when it starts. SSR rules apply only while the devtools server runs, so they stop when it closes, for example after a config edit that removes the Vite plugin. When the overlay connects with the `http` inspector or `actions.http` off, it removes the stored client rules and the page stops applying client rules until a later load turns both back on. Requests made before the overlay connects on that load can still fail once.

### Timeline and rule caps

The timeline keeps the last 200 SSR calls in total, and the last 200 client calls of each page. Set both with [`limits.httpCalls`](../getting-started/configuration.md#limits). Once older calls are dropped, the timeline says how many and which limit to raise. You can add up to 50 fault rules. At 50, **Add rule** stays off until you remove one.

## FAQ

<ngmd-accordion>
  <ngmd-accordion-item title="Why are there no SSR rows?">
    SSR runs in a different process from the devtools, or the route is prerendered. Mount the hub in the same server, and use <code>RenderMode.Server</code>.
  </ngmd-accordion-item>
  <ngmd-accordion-item title="Why does Warnings say not captured?">
    <code>providePangularHttp()</code> is missing from the app providers.
  </ngmd-accordion-item>
  <ngmd-accordion-item title="Why did my client calls disappear?">
    Client calls live in the page, so a reload clears them. SSR calls stay until <strong>Clear timeline</strong> or a server restart.
  </ngmd-accordion-item>
</ngmd-accordion>

## Where to next

<ngmd-card-grid columns="2">
  <ngmd-card icon="wrench" title="Set up SSR & HTTP" link="/guides/ssr-http" cta="Guide">
    The providers, their order, and the server setup.
  </ngmd-card>
  <ngmd-card icon="terminal" title="Angular CLI and Express" link="/getting-started/express" cta="Set up">
    Mount the hub in <code>server.ts</code>.
  </ngmd-card>
  <ngmd-card icon="compass" title="Router" link="/inspectors/router" cta="Open">
    HTTP requests per navigation, and render modes.
  </ngmd-card>
  <ngmd-card icon="shield" title="Security" link="/security" cta="Read">
    What is redacted, and what is not.
  </ngmd-card>
</ngmd-card-grid>
