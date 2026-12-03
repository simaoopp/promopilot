import { AppError } from '../../middleware/errorHandler.js';

// Bound only access-context reads, not long-running administrative mutations.
// JWT validation, profile loading and every permission check remain mandatory.
export function readAccessContext(req, query, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let timer, settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      req.off?.('aborted', cancelled); req.res?.off?.('close', closed);
      controller.abort(); error ? reject(error) : resolve(value);
    };
    const cancelled = () => finish(new AppError('REQUEST_ABORTED', 'Pedido cancelado.', { status: 499 }));
    const closed = () => { if (!req.res?.writableEnded) cancelled(); };
    if (req.aborted || req.res?.destroyed) { cancelled(); return; }
    req.once?.('aborted', cancelled); req.res?.once?.('close', closed);
    timer = setTimeout(() => finish(new AppError('ACCESS_CONTEXT_TIMEOUT', 'A verificação de permissões demorou demasiado tempo. Tente novamente.', { status: 503 })), timeoutMs);
    try {
      const operation = typeof query.abortSignal === 'function' ? query.abortSignal(controller.signal) : query;
      Promise.resolve(operation).then(value => finish(null, value), error => finish(error));
    } catch (error) { finish(error); }
  });
}
