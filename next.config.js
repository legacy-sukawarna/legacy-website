/** @type {import('next').NextConfig} */
const nextConfig = {
  poweredByHeader: false,
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "lh3.googleusercontent.com" },
      { protocol: "https", hostname: "pwdcmawzdozifixwxuoq.supabase.co" },
      { protocol: "https", hostname: "cgmpmxqopvgyjxsrrgbd.supabase.co" },
      { protocol: "https", hostname: "i.playboard.app" },
    ],
  },
};

module.exports = nextConfig;
