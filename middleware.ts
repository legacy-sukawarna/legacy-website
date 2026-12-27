import { type NextRequest, NextResponse } from "next/server";
import { updateSession } from "@/lib/supabase/middleware";
import { handleMiddlewareRequest } from "@/lib/public-site-guard";

export async function middleware(request: NextRequest) {
  return handleMiddlewareRequest(request, {
    publicSiteOnly: process.env.NEXT_PUBLIC_PUBLIC_SITE_ONLY === "true",
    next: () => NextResponse.next(),
    redirect: (url) => NextResponse.redirect(url),
    methodNotAllowed: () =>
      new NextResponse("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD, OPTIONS" },
      }),
    updateSession,
  });
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - images - .svg, .png, .jpg, .jpeg, .gif, .webp
     * Feel free to modify this pattern to include more paths.
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
