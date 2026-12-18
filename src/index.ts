import express, { type Request, type Response, type NextFunction } from "express";
import { createHash, randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerTools } from "./tools.js";
import { authenticate, InvalidCredentialsError, jwtExp, withXrayToken } from "./xray.js";

// ---- OAuth sin secretos en el servidor ----
// El "OAuth Client ID / Secret" que el usuario carga en su cliente MCP (Claude, ChatGPT, VS Code, Cursor...)
// ES su API Key de Xray. /token canjea esas credenciales por un JWT de Xray y lo entrega como access_token;
// el servidor no guarda nada. El código de autorización solo transporta el reto PKCE (no es un secreto:
// sin client_secret válido no sirve para nada).

const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_CRED_LEN = 256;

// Callbacks OAuth de clientes MCP conocidos. `*` = un segmento de ruta cualquiera.
const DEFAULT_REDIRECTS = [
  // Claude (web, escritorio, móvil)
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  // ChatGPT (conectores / developer mode y GPT Actions)
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://chatgpt.com/aip/*/oauth/callback",
  "https://chat.openai.com/aip/*/oauth/callback",
  // VS Code / GitHub Copilot
  "https://vscode.dev/redirect",
  "https://insiders.vscode.dev/redirect",
];
// Esquemas propios de apps de escritorio (RFC 8252). Lista cerrada: abrir cualquier esquema convertiría
// /authorize en un redirector hacia handlers peligrosos del sistema (ms-msdt:, search-ms:, etc.).
const NATIVE_SCHEMES = ["cursor:", "vscode:", "vscode-insiders:", "windsurf:"];
const EXTRA_REDIRECTS = (process.env.OAUTH_REDIRECT_URIS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const patternToRegex = (p: string) => new RegExp("^" + p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/?#]+") + "$");
const REDIRECT_PATTERNS = [...DEFAULT_REDIRECTS, ...EXTRA_REDIRECTS].map(patternToRegex);

function redirectAllowed(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash || u.username || u.password) return false;
  // Clientes locales en loopback, cualquier puerto (Claude Code, MCP Inspector, Gemini CLI, Copilot...)
  if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return true;
  if (NATIVE_SCHEMES.includes(u.protocol)) return true;
  return u.protocol === "https:" && REDIRECT_PATTERNS.some((re) => re.test(uri));
}

// URL pública: PUBLIC_URL > RENDER_EXTERNAL_URL (la define Render) > derivada de la request.
// Preferir una fija evita que un Host / X-Forwarded-Host manipulado altere la metadata OAuth.
const FIXED_BASE = (process.env.PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? "").replace(/\/$/, "");
const baseUrl = (req: Request) => FIXED_BASE || `${req.protocol}://${req.get("host")}`;
const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64url");

interface AuthCode { c: string; r: string; ch: string; e: number }

function oauthError(res: Response, status: number, error: string, description: string): void {
  res.status(status).set("Cache-Control", "no-store").json({ error, error_description: description });
}

const validCred = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= MAX_CRED_LEN;

// Credenciales del cliente: client_secret_basic o client_secret_post.
function clientCredentials(req: Request): { id: string; secret: string } | null {
  const basic = req.headers.authorization?.match(/^Basic\s+(.+)$/i)?.[1];
  if (basic) {
    const raw = Buffer.from(basic, "base64").toString("utf8");
    const i = raw.indexOf(":");
    try {
      const id = decodeURIComponent(raw.slice(0, i)), secret = decodeURIComponent(raw.slice(i + 1));
      if (i > 0 && validCred(id) && validCred(secret)) return { id, secret };
    } catch { /* codificación inválida: probar el body */ }
  }
  const { client_id, client_secret } = req.body ?? {};
  return validCred(client_id) && validCred(client_secret) ? { id: client_id, secret: client_secret } : null;
}

// ---- Rate limiting por IP (ventana fija, en memoria) ----
// Protección "best effort" por instancia contra fuerza bruta de API Keys y abuso; no es estado de sesión
// ni afecta la lógica de las requests, así que convive con el modelo stateless.
function rateLimit(name: string, max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); }, windowMs).unref();
  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now(), key = req.ip ?? "?";
    let h = hits.get(key);
    if (!h || h.reset <= now) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
    if (++h.n <= max) return next();
    res.set("Retry-After", String(Math.ceil((h.reset - now) / 1000)));
    console.error(`rate limit ${name}: ${key}`);
    res.status(429).json({ error: "too_many_requests", error_description: "Demasiadas peticiones; reintentá más tarde." });
  };
}
const envInt = (name: string, def: number) => { const n = Number(process.env[name]); return Number.isInteger(n) && n > 0 ? n : def; };
const authLimiter = rateLimit("oauth", envInt("RATE_LIMIT_AUTH", 30), 10 * 60 * 1000); // por 10 min
const mcpLimiter = rateLimit("mcp", envInt("RATE_LIMIT_MCP", 300), 60 * 1000); // por minuto

// Exige Bearer con un JWT de Xray vigente; si no, 401 con el puntero a la metadata OAuth.
function auth(req: Request, res: Response, next: NextFunction): void {
  const token = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? "";
  const exp = token.length <= 8192 ? jwtExp(token) : null;
  if (exp && exp * 1000 > Date.now()) { res.locals.xrayToken = token; return next(); }
  res.set("WWW-Authenticate", `Bearer resource_metadata="${baseUrl(req)}/.well-known/oauth-protected-resource"`);
  res.status(401).json({ error: "No autorizado" });
}

function createServer(): McpServer {
  const server = new McpServer({ name: "xray-mcp-server", version: "1.0.0" });
  registerTools(server);
  return server;
}

// Saltos de proxy confiables (Render/Railway/Cloud Run = 1). Con `true` cualquiera podría falsear su IP
// vía X-Forwarded-For y saltarse el rate limiting.
const trustProxy = (v = process.env.TRUST_PROXY ?? "1") => (/^\d+$/.test(v) ? Number(v) : v === "true" ? true : v === "false" ? false : v);

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", trustProxy());
app.use((_req, res, next) => { // cabeceras de seguridad + CORS (clientes de navegador como MCP Inspector)
  res.set({
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    // Sin cookies: la auth va en Authorization, así que "*" no expone sesiones de terceros.
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
  });
  if (_req.method === "OPTIONS") { res.sendStatus(204); return; }
  next();
});
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "16kb" }));
app.get("/", (_req, res) => { res.json({ ok: true, service: "xray-mcp-server" }); });

const protectedResource = (req: Request, res: Response) => {
  res.json({ resource: `${baseUrl(req)}/mcp`, authorization_servers: [baseUrl(req)], bearer_methods_supported: ["header"] });
};
app.get("/.well-known/oauth-protected-resource", protectedResource);
app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

const asMetadata = (req: Request, res: Response) => {
  const base = baseUrl(req);
  res.json({
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
  });
};
app.get("/.well-known/oauth-authorization-server", asMetadata);
app.get("/.well-known/oauth-authorization-server/mcp", asMetadata);

app.get("/authorize", authLimiter, (req, res) => {
  const q = req.query as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const redirect_uri = str(q.redirect_uri), state = str(q.state), client_id = str(q.client_id), code_challenge = str(q.code_challenge);
  if (!redirect_uri || redirect_uri.length > 2048 || !redirectAllowed(redirect_uri)) {
    return oauthError(res, 400, "invalid_request", "redirect_uri no permitido. Agregalo a OAUTH_REDIRECT_URIS en el servidor.");
  }
  const back = new URL(redirect_uri);
  if (state) back.searchParams.set("state", state.slice(0, 1024));
  // S256 = SHA-256 en base64url sin relleno: siempre 43 caracteres.
  if (str(q.response_type) !== "code" || !validCred(client_id) || !code_challenge || !/^[A-Za-z0-9_-]{43}$/.test(code_challenge) || str(q.code_challenge_method) !== "S256") {
    back.searchParams.set("error", "invalid_request");
    back.searchParams.set("error_description", "Se requiere response_type=code, client_id y PKCE S256.");
    return res.redirect(back.toString());
  }
  const code: AuthCode = { c: client_id, r: redirect_uri, ch: code_challenge, e: Date.now() + CODE_TTL_MS };
  back.searchParams.set("code", b64url(JSON.stringify(code)));
  res.redirect(back.toString());
});

function parseCode(code: unknown): AuthCode | null {
  if (typeof code !== "string" || code.length > 4096) return null;
  try {
    const p = JSON.parse(Buffer.from(code, "base64url").toString("utf8"));
    return typeof p?.c === "string" && typeof p.r === "string" && typeof p.ch === "string" && typeof p.e === "number" ? p : null;
  } catch {
    return null;
  }
}

app.post("/token", authLimiter, async (req, res) => {
  const creds = clientCredentials(req);
  if (!creds) return oauthError(res, 401, "invalid_client", "Faltan client_id/client_secret (API Key de Xray).");
  const { grant_type, code, code_verifier, redirect_uri } = req.body ?? {};

  if (grant_type === "authorization_code") {
    const parsed = parseCode(code);
    if (!parsed) return oauthError(res, 400, "invalid_grant", "Código inválido.");
    if (typeof code_verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(code_verifier)) {
      return oauthError(res, 400, "invalid_grant", "code_verifier inválido.");
    }
    const challenge = b64url(createHash("sha256").update(code_verifier).digest());
    if (parsed.e < Date.now() || parsed.c !== creds.id || parsed.r !== redirect_uri || parsed.ch !== challenge) {
      return oauthError(res, 400, "invalid_grant", "Código expirado o no coincide (client_id, redirect_uri o PKCE).");
    }
  } else if (grant_type !== "refresh_token") {
    return oauthError(res, 400, "unsupported_grant_type", "Solo authorization_code y refresh_token.");
  }

  // El refresh_token es opaco: renovar = volver a autenticar con las credenciales que el cliente reenvía.
  try {
    const token = await authenticate(creds.id, creds.secret);
    const exp = jwtExp(token);
    res.set({ "Cache-Control": "no-store", Pragma: "no-cache" }).json({
      access_token: token,
      token_type: "Bearer",
      expires_in: exp ? Math.max(0, exp - Math.floor(Date.now() / 1000) - 300) : 23 * 3600,
      refresh_token: randomBytes(32).toString("base64url"),
    });
  } catch (e) {
    if (e instanceof InvalidCredentialsError) return oauthError(res, 401, "invalid_client", e.message);
    console.error("Error autenticando con Xray:", (e as Error).message);
    oauthError(res, 502, "server_error", "No se pudo autenticar con Xray. Reintentá en unos minutos.");
  }
});

const handler = async (req: Request, res: Response): Promise<void> => {
  const server = createServer(); // modo stateless: un servidor por request
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { void transport.close(); void server.close(); });
  try {
    await server.connect(transport);
    await withXrayToken(res.locals.xrayToken as string, () => transport.handleRequest(req, res, req.body));
  } catch (e) {
    console.error("Error en /mcp:", (e as Error).message);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Error interno del servidor" }, id: null });
  }
};
const notAllowed = (_req: Request, res: Response) => { res.status(405).set("Allow", "POST").json({ error: "Método no permitido" }); };

app.post("/mcp", mcpLimiter, auth, handler);
app.get("/mcp", mcpLimiter, auth, notAllowed);
app.delete("/mcp", mcpLimiter, auth, notAllowed);

// JSON malformado u otros errores de middleware: respuesta genérica, sin stack trace.
app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
  const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error("Error no controlado:", err.message);
  res.status(status).json({ error: status === 500 ? "Error interno del servidor" : "Petición inválida" });
});

process.on("unhandledRejection", (e) => console.error("Promesa rechazada sin manejar:", (e as Error)?.message ?? e));

const port = Number(process.env.PORT ?? 3000);
const httpServer = app.listen(port, () => console.error(`xray-mcp-server escuchando en :${port}`));
httpServer.headersTimeout = 30_000;
httpServer.requestTimeout = 120_000;
process.on("SIGTERM", () => httpServer.close(() => process.exit(0)));
