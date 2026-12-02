// PM2 config for running the API on our own server (staging or production VM).
// Usage (after `npm ci && npm run build && npm run db:deploy`):
//   pm2 start ecosystem.config.cjs --env staging      (or --env production)
//   pm2 reload rentxplay-api                          (deploy without downtime)
// See docs/05-staging-server.md. CommonJS (.cjs) because the project itself is ES modules.
module.exports = {
  apps: [
    {
      name: "rentxplay-api",
      cwd: __dirname,
      script: "dist/server.js",
      // The server's settings live in .env next to this file (never committed).
      node_args: "--env-file-if-exists=.env",
      // One process per CPU core; PM2 shares incoming connections between them. Needs REDIS_URL so
      // every process counts rate limits together.
      instances: "max",
      exec_mode: "cluster",
      // Our server finishes open requests on SIGINT (up to 10 s); PM2's default is 1.6 s.
      kill_timeout: 10_000,
      // A process that leaks memory is restarted instead of slowing the server down.
      max_memory_restart: "500M",
      // Back off if it keeps crashing (a bad deploy, a missing setting) instead of spinning.
      exp_backoff_restart_delay: 200,
      time: true,
      merge_logs: true,
      env_staging: {
        // Staging runs in production mode, so it fails fast on unsafe settings exactly like production.
        NODE_ENV: "production",
        // Per process: with one process per core, 2 hashing threads each is plenty.
        UV_THREADPOOL_SIZE: "2",
      },
      env_production: {
        NODE_ENV: "production",
        UV_THREADPOOL_SIZE: "2",
      },
    },
  ],
};
