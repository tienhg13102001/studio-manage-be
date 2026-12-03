import { Request } from 'express';

const DEFAULT_HOST = 'yumestudio.id.vn';
const HOST_PATTERN = /^[a-zA-Z0-9.-]+(:\d+)?$/;

export interface FormSeoMetaParams {
  origin: string;
  customerId: string;
  className?: string;
  schoolName?: string;
  shootDate?: Date | null;
  packageName?: string | null;
}

/** Escape HTML special characters for safe attribute and text interpolation. */
export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Resolve request origin from forwarded headers with host validation. */
export const resolveOrigin = (req: Request): string => {
  const rawProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const proto =
    rawProto === 'http' || rawProto === 'https'
      ? rawProto
      : req.protocol === 'http'
        ? 'http'
        : 'https';

  const rawHost = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0]?.trim();
  const host = rawHost && HOST_PATTERN.test(rawHost) ? rawHost : DEFAULT_HOST;

  return `${proto}://${host}`;
};

/** Format shoot date as DD/MM/YYYY in Vietnam timezone. */
export const formatShootDate = (date: Date): string => {
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: 'Asia/Ho_Chi_Minh',
  });
};

/** Build Open Graph, Twitter, canonical, and title tags for `/form/:customer`. */
export const buildFormSeoMeta = ({
  origin,
  customerId,
  className,
  schoolName,
  shootDate,
  packageName,
}: FormSeoMetaParams): string => {
  const canonicalUrl = `${origin}/form/${encodeURIComponent(customerId)}`;
  const imageUrl = `${origin}/og-form.jpg`;

  let title: string;
  let description: string;
  let imageAlt: string;

  if (className) {
    const classLabel = schoolName ? `${className} · ${schoolName}` : className;
    title = `Nhập thông tin học sinh — ${classLabel} | Yume Studio`;

    const details: string[] = [];
    if (shootDate) {
      const formattedDate = formatShootDate(shootDate);
      if (formattedDate) details.push(`Ngày chụp ${formattedDate}`);
    }
    if (packageName) details.push(`Gói ${packageName}`);

    description = details.length
      ? `Điền số đo chiều cao, cân nặng và chọn trang phục chụp kỷ yếu lớp ${classLabel}. ${details.join(' · ')}.`
      : `Điền số đo chiều cao, cân nặng và chọn trang phục chụp kỷ yếu lớp ${classLabel} cùng Yume Studio.`;
    imageAlt = `Nhập thông tin học sinh lớp ${classLabel} — Yume Studio`;
  } else {
    title = 'Nhập thông tin học sinh | Yume Studio';
    description =
      'Biểu mẫu điền số đo chiều cao, cân nặng và chọn trang phục chụp ảnh kỷ yếu — Yume Studio.';
    imageAlt = 'Nhập thông tin học sinh — Yume Studio';
  }

  const lines = [
    `    <title>${escapeHtml(title)}</title>`,
    `    <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />`,
    `    <meta name="description" content="${escapeHtml(description)}" />`,
    `    <meta property="og:type" content="website" />`,
    `    <meta property="og:site_name" content="Yume Studio" />`,
    `    <meta property="og:locale" content="vi_VN" />`,
    `    <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />`,
    `    <meta property="og:title" content="${escapeHtml(title)}" />`,
    `    <meta property="og:description" content="${escapeHtml(description)}" />`,
    `    <meta property="og:image" content="${escapeHtml(imageUrl)}" />`,
    ...(imageUrl.startsWith('https://')
      ? [`    <meta property="og:image:secure_url" content="${escapeHtml(imageUrl)}" />`]
      : []),
    `    <meta property="og:image:type" content="image/jpeg" />`,
    `    <meta property="og:image:width" content="1200" />`,
    `    <meta property="og:image:height" content="630" />`,
    `    <meta property="og:image:alt" content="${escapeHtml(imageAlt)}" />`,
    `    <meta name="twitter:card" content="summary_large_image" />`,
    `    <meta name="twitter:title" content="${escapeHtml(title)}" />`,
    `    <meta name="twitter:description" content="${escapeHtml(description)}" />`,
    `    <meta name="twitter:image" content="${escapeHtml(imageUrl)}" />`,
  ];

  return lines.join('\n');
};

/** Replace SEO marker block (or `<title>`) in HTML template with dynamic tags. */
export const injectSeoMeta = (templateHtml: string, metaBlock: string): string => {
  const markerRegex = /<!--\s*SEO_META_START\s*-->[\s\S]*?<!--\s*SEO_META_END\s*-->/;
  if (markerRegex.test(templateHtml)) {
    return templateHtml.replace(
      markerRegex,
      () => `<!-- SEO_META_START -->\n${metaBlock}\n    <!-- SEO_META_END -->`,
    );
  }
  return templateHtml.replace(/<title>[\s\S]*?<\/title>/i, () => metaBlock);
};
