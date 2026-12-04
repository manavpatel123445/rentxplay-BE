import type { UserRole } from "../generated/prisma/enums.ts";

declare global {
  namespace Express {
    interface Request {
      /** Set by requireAuth from a valid access token and active session row. */
      auth?: {
        userId: string;
        role: UserRole;
        sessionId: string;
        emailVerified: boolean;
        phoneVerified: boolean;
      };
      /** The website visitor's address, vouched for by the website server (see web-proxy.ts). */
      clientIp?: string;
      /** True when the request came through the website server with the right WEB_PROXY_SECRET. */
      viaWebProxy?: boolean;
    }
  }
}

export {};
