import { defineSingleton } from '../content/define'
import type { EntryView } from '../content/types'
import { boolean, group, image, json, number, select, text, textarea } from '../fields/builders'
import type { DataLoader } from './loader'

/** Absolute https URL, or a site path starting with a single `/`. */
const CANONICAL_RE = /^(?:https:\/\/[^\s/\\]\S*|\/(?![/\\])[^\s\\]*)$/

/** Per-entry SEO overrides, added to every collection that has an item route. */
export const SEO_GROUP = group(
  {
    title: text({
      maxLength: 120,
      label: { en: 'Page title', vi: 'Tiêu đề trang' },
      help: { en: 'Leave empty to use the title.', vi: 'Để trống để dùng tiêu đề.' },
    }),
    description: textarea({
      maxLength: 320,
      label: { en: 'Description', vi: 'Mô tả' },
      help: {
        en: 'Empty: the first 160 characters of the summary are used.',
        vi: 'Để trống: dùng 160 ký tự đầu của tóm tắt.',
      },
    }),
    share_image: image({
      label: { en: 'Share image', vi: 'Ảnh chia sẻ' },
      help: {
        en: 'Used when the page is shared on social media.',
        vi: 'Dùng khi trang được chia sẻ trên mạng xã hội.',
      },
    }),
    canonical: text({
      maxLength: 500,
      pattern: CANONICAL_RE,
      label: { en: 'Canonical address', vi: 'Địa chỉ chuẩn (canonical)' },
      help: {
        en: 'Only if this page copies content from another address.',
        vi: 'Chỉ dùng khi trang này sao chép nội dung từ địa chỉ khác.',
      },
    }),
    noindex: boolean({
      label: {
        en: 'Hide this page from search engines',
        vi: 'Ẩn trang này khỏi công cụ tìm kiếm',
      },
    }),
  },
  { localized: true, label: { en: 'Search appearance', vi: 'Hiển thị khi tìm kiếm' } },
)

/** Built-in site settings singleton, injected by `resolveConfig`. */
export const SITE_SINGLETON = defineSingleton('site', {
  label: { en: 'Site settings', vi: 'Cài đặt trang web' },
  drafts: true,
  access: {
    read: 'public',
    create: 'settings.manage',
    update: 'settings.manage',
    delete: 'settings.manage',
    publish: 'settings.manage',
  },
  fields: {
    name: text({
      localized: true,
      label: { en: 'Site name', vi: 'Tên trang web' },
      help: {
        en: 'Shown in search results and when pages are shared.',
        vi: 'Hiển thị trong kết quả tìm kiếm và khi trang được chia sẻ.',
      },
    }),
    // A set title template must contain the `%s` placeholder.
    title_template: text({
      localized: true,
      pattern: /%s/,
      label: { en: 'Title template', vi: 'Mẫu tiêu đề' },
      help: {
        en: '%s is replaced by the page title, e.g. “%s · Example Co.”. Empty: “%s · site name”.',
        vi: '%s được thay bằng tiêu đề trang, ví dụ “%s · Example Co.”. Để trống: “%s · tên trang web”.',
      },
    }),
    description: textarea({
      localized: true,
      label: { en: 'Site description', vi: 'Mô tả trang web' },
      help: {
        en: 'Used by pages that have no description of their own.',
        vi: 'Dùng cho các trang không có mô tả riêng.',
      },
    }),
    share_image: image({
      label: { en: 'Share image', vi: 'Ảnh chia sẻ' },
      help: {
        en: 'Used when a page without its own image is shared on social media.',
        vi: 'Dùng khi một trang không có ảnh riêng được chia sẻ trên mạng xã hội.',
      },
    }),
    org: group(
      {
        name: text({ label: { en: 'Name', vi: 'Tên' } }),
        logo: image({ label: { en: 'Logo', vi: 'Logo' } }),
        street: text({ label: { en: 'Street address', vi: 'Địa chỉ' } }),
        locality: text({ label: { en: 'City', vi: 'Thành phố' } }),
        region: text({ label: { en: 'Region', vi: 'Tỉnh / vùng' } }),
        postal_code: text({ label: { en: 'Postal code', vi: 'Mã bưu chính' } }),
        country: text({
          label: { en: 'Country', vi: 'Quốc gia' },
          help: { en: 'Two-letter code, e.g. VN.', vi: 'Mã hai chữ cái, ví dụ VN.' },
        }),
        phone: text({ label: { en: 'Phone', vi: 'Điện thoại' } }),
        email: text({ label: { en: 'Email', vi: 'Email' } }),
        lat: number({ label: { en: 'Latitude', vi: 'Vĩ độ' } }),
        lng: number({ label: { en: 'Longitude', vi: 'Kinh độ' } }),
        opening_hours: json({ label: { en: 'Opening hours', vi: 'Giờ mở cửa' } }),
        same_as: json({
          label: { en: 'Profiles elsewhere', vi: 'Trang hồ sơ khác' },
          help: {
            en: 'Full addresses of your pages on social networks and directories.',
            vi: 'Địa chỉ đầy đủ các trang của bạn trên mạng xã hội và danh bạ.',
          },
        }),
      },
      {
        label: { en: 'Organization', vi: 'Tổ chức' },
        help: {
          en: 'Tells search engines who runs the site.',
          vi: 'Cho công cụ tìm kiếm biết ai vận hành trang web.',
        },
      },
    ),
    org_type: select(['Organization', 'LocalBusiness'], {
      label: { en: 'Organization type', vi: 'Loại tổ chức' },
      optionLabels: {
        Organization: { en: 'Organization', vi: 'Tổ chức' },
        LocalBusiness: { en: 'Local business', vi: 'Doanh nghiệp địa phương' },
      },
    }),
    verification: group(
      {
        google: text({ label: { en: 'Google', vi: 'Google' } }),
        bing: text({ label: { en: 'Bing', vi: 'Bing' } }),
      },
      {
        label: { en: 'Search engine verification', vi: 'Xác minh với công cụ tìm kiếm' },
        help: {
          en: 'The content value of each verification meta tag.',
          vi: 'Giá trị content của từng thẻ meta xác minh.',
        },
      },
    ),
    analytics_token: text({
      label: { en: 'Web Analytics token', vi: 'Mã Web Analytics' },
      help: {
        en: 'The Cloudflare Web Analytics token. Empty: no analytics.',
        vi: 'Mã Cloudflare Web Analytics. Để trống: không thống kê.',
      },
    }),
  },
})

/**
 * The singleton `name` as a page in `locale` shows it: its view in that locale, else (it was not
 * published there) the default-locale view without its localized fields, so shared settings still
 * apply while localized text never leaks across locales. `null` when neither exists.
 */
export async function settingsView(
  loader: DataLoader,
  name: string,
  locale: string,
): Promise<EntryView | null> {
  const own = await loader.singleton(name, locale)
  if (own !== null && own.locale === locale) return own
  const fallbackLocale = loader.config.locales.default
  const base =
    own ?? (locale === fallbackLocale ? null : await loader.singleton(name, fallbackLocale))
  if (base === null) return null
  const localized = new Set(loader.config.collections.get(name)?.localizedFields ?? [])
  const fields = Object.fromEntries(Object.entries(base.fields).filter(([k]) => !localized.has(k)))
  return { ...base, locale: fallbackLocale, fields }
}
