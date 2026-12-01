import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import type { IncomingMessage } from "node:http";

interface MockSignalEntry {
  id: number;
  sessionId: string;
  senderId: string;
  kind: string;
  payload: string;
  createdAt: string;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) =>
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
    );
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function mockSyncPlugin(): Plugin {
  let sharedRaw: string | null = null;
  let signalSeq = 0;
  let signals: MockSignalEntry[] = [];

  return {
    name: "cliniccare-mock-sync",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/__mock_db", async (req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "no-store");
        if (req.method === "GET") {
          res.end(sharedRaw ?? "null");
          return;
        }
        if (req.method === "PUT") {
          const body = await readBody(req);
          if (body.trim()) sharedRaw = body;
          res.end('{"ok":true}');
          return;
        }
        if (req.method === "DELETE") {
          sharedRaw = null;
          signals = [];
          res.end('{"ok":true}');
          return;
        }
        res.statusCode = 405;
        res.end('{"error":"Method not allowed"}');
      });

      server.middlewares.use("/__mock_signals", async (req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "no-store");
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (req.method === "POST") {
          const raw = await readBody(req);
          try {
            const parsed = JSON.parse(raw) as {
              sessionId?: string;
              senderId?: string;
              kind?: string;
              payload?: string;
            };
            const entry: MockSignalEntry = {
              id: ++signalSeq,
              sessionId: String(parsed.sessionId ?? ""),
              senderId: String(parsed.senderId ?? ""),
              kind: String(parsed.kind ?? ""),
              payload: String(parsed.payload ?? ""),
              createdAt: new Date().toISOString(),
            };
            signals.push(entry);
            if (signals.length > 500) signals = signals.slice(-500);
            res.end(JSON.stringify({ accepted: true, id: entry.id }));
          } catch {
            res.statusCode = 400;
            res.end('{"error":"Invalid signal payload"}');
          }
          return;
        }
        if (req.method === "GET") {
          const sessionId = url.searchParams.get("sessionId") ?? "";
          const senderId = url.searchParams.get("senderId") ?? "";
          const after = Number(url.searchParams.get("after") ?? 0);
          const cutoff = Date.now() - 300_000;
          const rows = signals
            .filter(
              (s) =>
                s.sessionId === sessionId &&
                s.senderId !== senderId &&
                s.id > after &&
                Date.parse(s.createdAt) > cutoff,
            )
            .slice(0, 100)
            .map(({ id, kind, payload, createdAt }) => ({ id, kind, payload, createdAt }));
          res.end(JSON.stringify(rows));
          return;
        }
        if (req.method === "DELETE") {
          const sessionId = url.searchParams.get("sessionId");
          signals = sessionId ? signals.filter((s) => s.sessionId !== sessionId) : [];
          res.end('{"ok":true}');
          return;
        }
        res.statusCode = 405;
        res.end('{"error":"Method not allowed"}');
      });
    },
  };
}

// Cổng 5173 là origin duy nhất đăng ký cho Keycloak client `clinic-web`
// (infra/keycloak/realm-template.json). Một ứng dụng duy nhất phục vụ mọi vai trò nên
// không còn xung đột cổng giữa các frontend.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "");
  const isMock = mode === "mock" || env.VITE_MOCK === "true";
  return {
    plugins: isMock ? [react(), mockSyncPlugin()] : [react()],
    resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        "/api": {
          target: env.API_PROXY_TARGET || "http://localhost:8080",
          changeOrigin: true,
        },
      },
    },
    preview: { port: 5173, strictPort: true },
  };
});
