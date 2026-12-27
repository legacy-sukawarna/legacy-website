export const LEGACY_TIME_ZONE = "Asia/Jakarta";

export const formatLocalizedDate = (
  value: string,
  language: "en" | "id",
  month: "short" | "long" = "short",
): string | null => {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return null;
  }

  return date.toLocaleDateString(language === "id" ? "id-ID" : "en-US", {
    year: "numeric",
    month,
    day: "numeric",
    timeZone: LEGACY_TIME_ZONE,
  });
};
