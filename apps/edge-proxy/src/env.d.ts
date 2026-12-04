// Secret bindings are not emitted by `wrangler types`; declare them here.
declare namespace Cloudflare {
  interface Env {
    /**
     * Shared with the API's EDGE_PROXY_SHARED_SECRET
     * (`wrangler secret put EDGE_PROXY_SHARED_SECRET --env production`).
     * Optional so the Worker keeps proxying before the secret is provisioned.
     */
    EDGE_PROXY_SHARED_SECRET?: string;
    ORIGIN_ROUTE_KEY?: string;
    /**
     * Comma-separated addresses allowed to call the AX read route
     * (`wrangler secret put AX_READ_ALLOWED_IPS --env production`). A secret so the
     * company's egress address stays out of the repository. Unset: the route answers 404.
     */
    AX_READ_ALLOWED_IPS?: string;
  }
}
