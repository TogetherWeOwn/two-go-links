---
name: test-redirects
description: Use when verifying a change to a route, a response header, or telemetry in a real run of the Worker.
---

1. `vp run dev` and note the printed port.
2. `curl -sI http://localhost:<port>/join` and check the status, `Location`, and the four security headers.
3. Check an unknown path and a path with a query string: both must land on the fallback or route destination with the query stripped.
4. Report the commands and the responses you saw.
