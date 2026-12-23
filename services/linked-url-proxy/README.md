overleaf/linked-url-proxy
===============

An API for providing linked url proxy

Restricted LLM webpage retrieval
-------------------------------

When `LLM_WEB_FETCH_ENABLED=true`, the private proxy additionally exposes
`POST /llm` with a JSON body containing a single `url`. It returns inert JSON
with the final URL, content type and UTF-8 page content. The original linked-file
route is unchanged. The restricted route rejects non-public or blocked IPs,
ignores linked-file allowlist exceptions, checks every redirect, pins DNS and
limits downloads. `LLM_WEB_FETCH_ALLOWED_HOSTS` optionally limits destinations
to specific hosts and their subdomains. Keep this endpoint on a private network
accessible only to trusted Overleaf services. Set institutional blocked networks
and outbound firewall restrictions independently.

Run the restricted-route unit tests in the installed workspace with:

```sh
yarn node --test test/unit/RestrictedWebFetch.test.mjs
```

License
=======
The code in this repository is released under the GNU AFFERO GENERAL PUBLIC LICENSE, version 3.

Copyright (c) yu-i-i (https://github.com/yu-i-i/overleaf-cep), 2025.
