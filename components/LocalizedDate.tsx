"use client";

import { useLanguage } from "@/providers/language-provider";
import { formatLocalizedDate } from "@/lib/localized-date";

type LocalizedDateProps = {
  value: string;
  month?: "short" | "long";
};

export const LocalizedDate = ({ value, month = "short" }: LocalizedDateProps) => {
  const { language } = useLanguage();
  const formatted = formatLocalizedDate(value, language, month);

  if (!formatted) {
    return null;
  }

  return <time dateTime={value}>{formatted}</time>;
};
