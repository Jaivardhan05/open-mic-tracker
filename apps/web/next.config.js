import { networkInterfaces } from 'node:os';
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

/** @type {import('next').NextConfig} */
const nextConfig = {
  transpilePackages: ['@repo/types'],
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
        destination: 'http://localhost:8080/api/:path*',
      },
    ];
  },
};

export default nextConfig;
