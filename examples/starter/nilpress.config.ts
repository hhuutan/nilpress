import {
  attachments,
  boolean,
  defineCollection,
  defineConfig,
  defineForm,
  defineSingleton,
  image,
  images,
  phone,
  relation,
  richText,
  select,
  slug,
  text,
  textarea,
} from '@nilpress/core'
import { indexNow } from '@nilpress/plugin-indexnow'
import { telegram } from '@nilpress/plugin-telegram'
import theme from '@nilpress/theme-starter'

export default defineConfig({
  site: { url: 'https://www.example.com', name: 'Example Co.' },
  locales: { default: 'en', available: ['en', 'vi'] },
  // Form submissions, login attempts, passkey challenges and the purge queue live in a second
  // D1 database (DB_AUX in wrangler.jsonc), so spam and login floods never slow down editors.
  auxDatabase: true,
  theme,
  collections: [
    defineCollection('projects', {
      label: { en: 'Projects', vi: 'Dự án' },
      drafts: true,
      access: { read: 'public' },
      routes: {
        list: { en: '/projects', vi: '/du-an' },
        item: { en: '/projects/:slug', vi: '/du-an/:slug' },
      },
      schema: {
        type: 'CreativeWork',
        map: { name: 'title', description: 'summary', image: 'cover' },
      },
      fields: {
        title: text({
          required: true,
          localized: true,
          searchable: true,
          label: { en: 'Title', vi: 'Tiêu đề' },
        }),
        slug: slug({ localized: true, from: 'title', label: { en: 'Slug', vi: 'Đường dẫn' } }),
        summary: textarea({
          localized: true,
          searchable: true,
          label: { en: 'Summary', vi: 'Tóm tắt' },
        }),
        body: richText({
          localized: true,
          searchable: true,
          label: { en: 'Story', vi: 'Nội dung' },
        }),
        cover: image({ label: { en: 'Cover image', vi: 'Ảnh bìa' } }),
        gallery: images({ max: 12, label: { en: 'Gallery', vi: 'Thư viện ảnh' } }),
        category: relation('categories', { label: { en: 'Category', vi: 'Danh mục' } }),
        featured: boolean({
          filterable: true,
          label: { en: 'Featured on the home page', vi: 'Nổi bật trên trang chủ' },
        }),
        related: relation('projects', {
          many: true,
          label: { en: 'Related projects', vi: 'Dự án liên quan' },
        }),
      },
    }),
    defineCollection('categories', {
      label: { en: 'Categories', vi: 'Danh mục' },
      drafts: true,
      access: { read: 'public' },
      fields: {
        name: text({ required: true, localized: true, label: { en: 'Name', vi: 'Tên' } }),
        slug: slug({ localized: true, from: 'name', label: { en: 'Slug', vi: 'Đường dẫn' } }),
      },
    }),
  ],
  singletons: [
    defineSingleton('contact-info', {
      label: { en: 'Contact extras', vi: 'Thông tin liên hệ bổ sung' },
      // Phone, email and address live in the site settings (Organization), which also feed the
      // LocalBusiness data; this singleton only holds what those settings lack.
      drafts: true,
      access: { read: 'public' },
      fields: {
        hours: text({ localized: true, label: { en: 'Opening hours', vi: 'Giờ mở cửa' } }),
        service_area: text({
          localized: true,
          label: { en: 'Service area', vi: 'Khu vực phục vụ' },
        }),
      },
    }),
  ],
  forms: [
    defineForm('quote-request', {
      label: { en: 'Quote requests', vi: 'Yêu cầu báo giá' },
      turnstile: true,
      redirect: 'thanks',
      fields: {
        name: text({ required: true, label: { en: 'Name', vi: 'Họ tên' } }),
        phone: phone({ required: true, label: { en: 'Phone', vi: 'Số điện thoại' } }),
        service: select(['kitchen', 'bathroom', 'whole-home', 'other'], {
          label: { en: 'Service', vi: 'Dịch vụ' },
          optionLabels: {
            kitchen: { en: 'Kitchen', vi: 'Nhà bếp' },
            bathroom: { en: 'Bathroom', vi: 'Phòng tắm' },
            'whole-home': { en: 'Whole-home renovation', vi: 'Cải tạo trọn gói' },
            other: { en: 'Something else', vi: 'Việc khác' },
          },
        }),
        message: textarea({ label: { en: 'Message', vi: 'Nội dung' } }),
        photos: attachments({ max: 3, label: { en: 'Photos', vi: 'Ảnh' } }),
      },
      statuses: {
        new: { en: 'New', vi: 'Mới' },
        contacted: { en: 'Contacted', vi: 'Đã liên hệ' },
        won: { en: 'Won', vi: 'Thành công' },
        lost: { en: 'Lost', vi: 'Không thành' },
      },
    }),
  ],
  // Both plugins stay inactive until their keys are set (see .dev.vars.example).
  plugins: [telegram(), indexNow()],
})
