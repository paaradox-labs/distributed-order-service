import { expressjwt, GetVerificationKey } from "express-jwt";
import { Request } from "express";
import jwksClient from "jwks-rsa";
import config from "config";
import { AuthCookie } from "../../types/index.js";

export default expressjwt({
  secret: jwksClient.expressJwtSecret({
    jwksUri: config.get("auth.jwksUri"),
    cache: true,
    rateLimit: true,
  }) as GetVerificationKey,
  algorithms: ["RS256"],
  issuer: "auth-service",
  getToken(req: Request) {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string") {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      const token = match?.[1]?.trim();
      if (token && token !== "undefined") {
        return token;
      }
    }

    const cookies = req.cookies as Partial<AuthCookie> | undefined;
    return cookies?.accessToken || undefined;
  },
});
