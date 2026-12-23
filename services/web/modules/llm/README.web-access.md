# External web access

Server-side search and page retrieval are optional and independently disabled by
default. The existing provider-hosted search setting remains independent.

## Web service environment

```dotenv
LLM_WEB_SEARCH_ENABLED=true
LLM_WEB_SEARCH_URL=http://searxng:8080
LLM_WEB_FETCH_ENABLED=true
```

`LLM_WEB_SEARCH_URL` is the administrator-configured SearXNG base URL, reachable
from the web service. The assistant posts to its `/search` endpoint; enable JSON
in SearXNG's `search.formats`. No commercial API, keys, or automatic fallback
are integrated. Select the permitted upstream engines in SearXNG itself:
SearXNG is a metasearch engine, and its default engine set can include commercial
search engines. Strict SafeSearch is requested but is not an abuse filter.

For webpage retrieval, the existing `Settings.apis.linkedUrlProxy.url` must point
to the updated private linked-url-proxy service. Set `LLM_WEB_FETCH_ENABLED=true`
in **both** the web and linked-url-proxy processes. Do not expose the proxy or
SearXNG API publicly. The proxy uses its normal blocked-network configuration;
its ordinary linked-file allowlist exceptions do not apply to the `/llm` route.
Optionally restrict webpage retrieval further in the proxy environment:

```dotenv
LLM_WEB_FETCH_ALLOWED_HOSTS=arxiv.org,doi.org,hal.science
```

The comma/space-separated names permit the listed hosts and their subdomains.
Every redirect must satisfy the same restrictions. An empty list permits public
HTTP(S) destinations, subject to all address checks. Include publisher hosts
when DOI redirects are needed. Configure blocked networks and outbound firewall
rules for any institutional services with publicly routed addresses as well.

## Usage

The globe in chat is visible when provider search or server web access is
available. It starts on. Click it to turn search off (muted globe) or back
on for all chats. The choice is saved with the account. Guests use browser
storage when available. Clearing the conversation leaves this choice intact.

When both services are available, chat uses the provider. Otherwise it uses
the available service. A failed request never switches services. The model
decides whether a request needs a lookup. PDF inspections and dedicated
conversion requests run without web tools.
The server mode can be used with any model supporting native tool calls.
Returned web sources are shown with the answer; they are retrieved sources,
not guarantees that every reference is accurate. The existing source-edit
approval mechanism is unchanged.

Queries are sent to SearXNG and may reach its upstream engines. Page requests
originate from the linked-url-proxy host. Requests can contain unpublished
research, and network/access logging may retain them. Web content is untrusted
model input. Neither SafeSearch nor prompt instructions can guarantee that
searches are academically relevant or safe. Keep both tools disabled unless
this traffic is acceptable for the installation.

Each chat turn permits at most five combined search/fetch calls, including
failed calls. Search results are limited to five snippets; each model-facing
web result is limited to 8 KiB independently of the document source budget.
The proxy permits only HTTP(S) on default ports, no URL credentials, and at most
five redirects, with a 20-second deadline and 2 MiB decoded response limit.
Only text, HTML, JSON and XML are supported; binary PDFs, images and JavaScript
rendering are not supported. The web service has a 25-second request deadline.
There is no backend fallback to the ordinary linked-file route.
