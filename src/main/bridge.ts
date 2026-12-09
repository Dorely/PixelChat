import { createServer, type Socket } from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { prepareEndpoint, publishDiscovery, removeDiscovery } from '../shared/discovery';
import { AGENT_BRIDGE_EXCLUDED } from '../shared/operation-catalog';
import { WorkbenchError } from '../shared/workbench';
import { operationError, type Operations } from './operations';

/**
 * Local agent bridge: one authenticated JSON request per connection over a random named pipe
 * (Windows) or Unix socket (Linux). The endpoint and token are published only through protected
 * discovery (`shared/discovery.ts`), so only processes of the signed-in user can reach the operations.
 */
export async function startBridge(root: string, helper: string, operations: Operations) {
  const pipe = await prepareEndpoint(root, helper);
  const token = randomBytes(32).toString('hex');
  const clients = new Set<Socket>();
  let closing = false;
  const server = createServer(socket => {
    clients.add(socket); socket.setEncoding('utf8'); socket.setTimeout(60000, () => socket.destroy());
    socket.on('error', () => {}); socket.on('close', () => clients.delete(socket));
    let buffer = '', accepted = false;
    socket.on('data', data => {
      if (accepted) { socket.destroy(); return; }
      buffer += data;
      if (Buffer.byteLength(buffer) > 2 * 1024 * 1024) { socket.destroy(); return; }
      const end = buffer.indexOf('\n'); if (end < 0) return;
      accepted = true;
      void (async () => {
        try {
          const message = JSON.parse(buffer.slice(0, end));
          const supplied = Buffer.from(typeof message.token === 'string' ? message.token : '');
          if (supplied.length !== token.length || !timingSafeEqual(supplied, Buffer.from(token))) throw new WorkbenchError('UNAUTHORIZED', 'Invalid local bridge authentication.');
          if (closing) throw new WorkbenchError('CLOSING', 'PixelChat is closing.');
          // Authenticated: operations may wait for minutes (review and activity waits).
          socket.setTimeout(0);
          if (typeof message.operation === 'string' && AGENT_BRIDGE_EXCLUDED.has(message.operation)) throw new WorkbenchError('UNKNOWN_OPERATION', 'Unknown workbench operation.');
          const result = await operations.call(message.operation, message.args ?? {});
          if (!socket.destroyed) socket.end(JSON.stringify({ ok: true, result }) + '\n');
        } catch (e) { if (!socket.destroyed) socket.end(JSON.stringify(operationError(e)) + '\n'); }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(pipe, () => { server.off('error', reject); resolve(); }); });
  server.on('error', () => {});
  try { await publishDiscovery(root, helper, { version: 1, pipe, token, pid: process.pid }); } catch (e) { server.close(); throw e; }
  return { async close() { closing = true; await removeDiscovery(root); for (const socket of clients) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
