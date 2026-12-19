"""Image HEALTHCHECK: healthy while the server answers its discovery route without a server error.

Same probe the self-host packages declare in their compose files (which override this one).
"""

import http.client
import sys

try:
    connection = http.client.HTTPConnection("127.0.0.1", 3735, timeout=5)
    connection.request("GET", "/api/v1/authentication/is_etebase/")
    sys.exit(0 if connection.getresponse().status < 500 else 1)
except OSError:
    sys.exit(1)
