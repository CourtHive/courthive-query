// PM2 process definition for courthive-query (the read-model / query service).
// Mirrors courthive-hiveid / courthive-declarations. Env is supplied by the
// shared deploy `.env` (blue-green layout: current -> releases/<id>, .env
// symlinked from ../../shared/.env).

module.exports = {
  apps: [
    {
      name: 'courthive-query',
      script: 'build/main.js',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
