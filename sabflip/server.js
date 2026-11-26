'use strict';

const http = require('http');
const { createBackend } = require('./backend');

const backend = createBackend();
const server = http.createServer(backend.handler);
const port = Number(process.env.PORT) || 8080;

server.listen(port, () => console.log(`SabFlip running on http://localhost:${port}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => {
      backend.close();
      process.exit(0);
    });
  });
}
