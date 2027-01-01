import { networkInterfaces } from 'node:os';
import process from 'node:process';
import { photoRemotePatterns } from '@repo/types/photoHosts.js';

function getLocalNetworkIps() {
  const ips = [];
  for (const addresses of Object.values(networkInterfaces())) {
    for (const addr of addresses ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        ips.push(addr.address);
      }
    }
  }
  return ips;
}

// Where /api requests are forwarded. Read when the site is built, so a change needs a new build.
// A hosted build without it would forward to a localhost that is not there, so it fails instead.
function apiProxyTarget() {
  const target = process.env.API_PROXY_TARGET?.trim();
  if (!target) {
    if (process.env.VERCEL) throw new Error('API_PROXY_TARGET is not set: give it the address of the API.');
    return 'http://localhost:8080';
  }
  return new URL(target).origin;
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@repo/types'],
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'" },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
    ];
  },
  // Testing on a phone over the LAN hits the dev server via this machine's
  // current IP, which changes with DHCP — detect it instead of hardcoding
  // a value that goes stale and silently breaks hydration for LAN clients.
  allowedDevOrigins: getLocalNetworkIps(),
  images: {
    // Same list the API validates venue photos against (packages/types/photoHosts.js).
    remotePatterns: photoRemotePatterns(),
  },
  experimental: {
    // Dev only: with the debug channel on, a page restored by Back never hydrates and stays on "Loading...".
    reactDebugChannel: false,
    // The /api proxy below keeps only this much of a request body (10 MB unless set), cutting off
    // larger uploads. A payment proof is up to 3 images of 5 MB each, plus the form fields.
    proxyClientMaxBodySize: '17mb',
  },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `${apiProxyTarget()}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
