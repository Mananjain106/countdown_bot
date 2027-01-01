import { createServer, type Server } from 'node:http';

export interface HealthServer {
  port: number;
  close: () => Promise<void>;
}

/**
 * Start a small HTTP server for Render health checks.
 * GET /health returns 200 while the process is running.
 * This server does not keep the Discord bot online by itself.
 */
export function startHealthServer(isBotReady: () => boolean): Promise<HealthServer> {
  const port = Number(process.env.PORT) || 3000;

  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];

    if (req.method === 'GET' && path === '/health') {
      const body = JSON.stringify({
        status: 'ok',
        botReady: isBotReady(),
        uptimeSeconds: Math.round(process.uptime()),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', reject);
      console.log(`Health server started on http://0.0.0.0:${port}/health`);
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            // Close open keep-alive sockets so shutdown does not wait.
            server.closeAllConnections();
          }),
      });
    });
  });
}
