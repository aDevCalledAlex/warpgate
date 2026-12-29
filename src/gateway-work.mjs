// App-owned tracking: completion follows handler promises, not client sockets.
export function trackGatewayHandlers(app, isMutation = request => !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
  const active = new Map();
  let sequence = 0;
  const begin = name => {
    const id = ++sequence;
    active.set(id, { id, name, startedAt: Date.now() });
    return () => active.delete(id);
  };
  app.addHook('onRoute', route => {
    const handler = route.handler;
    // Preserve callback-style read handlers (including static file streams).
    // Making them async would resolve undefined before they send their body.
    route.handler = function (request, reply) {
      if (!isMutation(request)) return handler.call(this, request, reply);
      const finish = begin(`${request.method} ${route.url}`);
      const run = async () => {
        try { return await handler.call(this, request, reply); }
        finally { finish(); }
      };
      return run();
    };
  });
  return {
    begin,
    isBusy: () => active.size > 0,
    snapshot: () => [...active.values()].map(work => ({ ...work })),
  };
}
