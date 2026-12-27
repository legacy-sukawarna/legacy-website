import type { MetadataRoute } from "next";
import { getPublicPackages, getPublicPosts } from "@/lib/public-content";
import { siteUrl } from "@/lib/seo";

export const revalidate = 300;

const parseOptionalDate = (value: string | null | undefined): Date | undefined => {
  if (!value) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
};

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const baseUrl = siteUrl.replace(/\/$/, "");

  const staticRoutes: MetadataRoute.Sitemap = [
    {
      url: `${baseUrl}/`,
      changeFrequency: "daily",
      priority: 1,
    },
    {
      url: `${baseUrl}/sermons`,
      changeFrequency: "weekly",
      priority: 0.8,
    },
    {
      url: `${baseUrl}/blog`,
      changeFrequency: "weekly",
      priority: 0.8,
    },
    {
      url: `${baseUrl}/yearly-verse`,
      changeFrequency: "monthly",
      priority: 0.6,
    },
  ];

  try {
    const [packages, postsResponse] = await Promise.all([
      getPublicPackages(),
      getPublicPosts(undefined, 100),
    ]);

    const packageRoutes: MetadataRoute.Sitemap = packages
      .filter((pkg) => Boolean(pkg.slug))
      .map((pkg) => ({
        url: `${baseUrl}/blog/${encodeURIComponent(pkg.slug)}`,
        changeFrequency: "weekly",
        priority: 0.7,
      }));

    const postRoutes: MetadataRoute.Sitemap = postsResponse.results
      .filter((post) => Boolean(post.slug && post.package?.slug))
      .map((post) => {
        const lastModified = parseOptionalDate(post.published_at);
        return {
          url: `${baseUrl}/blog/${encodeURIComponent(post.package!.slug)}/${encodeURIComponent(post.slug)}`,
          ...(lastModified ? { lastModified } : {}),
          changeFrequency: "monthly",
          priority: 0.7,
        };
      });

    return [...staticRoutes, ...packageRoutes, ...postRoutes];
  } catch {
    return staticRoutes;
  }
}
