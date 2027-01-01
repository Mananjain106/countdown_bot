import { createServer, type Server } from 'node:http';
import { logger } from './logger.js';
import { getVoiceStateCount } from './voice.js';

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
    try {
      const path = (req.url ?? '/').split('?')[0];

      if (req.method === 'GET' && path === '/health') {
        const body = JSON.stringify({
          status: 'ok',
          botReady: isBotReady(),
          uptimeSeconds: Math.round(process.uptime()),
          memoryMb: Math.round(process.memoryUsage().rss / 1048576),
          voiceConnections: getVoiceStateCount(),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    } catch (error) {
      logger.error('Health check request failed.', error);
      try {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Error');
      } catch {
        // The socket is already closed.
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', reject);
      server.on('error', (error) => {
        // Never let a later server error crash the bot.
        logger.error('Health server error.', error);
      });
      logger.log(`Health server started on http://0.0.0.0:${port}/health`);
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
