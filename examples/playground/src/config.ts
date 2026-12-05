import {
  attachments,
  defineCollection,
  defineConfig,
  defineForm,
  defineSingleton,
  images,
  phone,
  relation,
  richText,
  slug,
  text,
  textarea,
} from '@nilpress/core'
import { theme } from './theme'

/**
 * The playground site: a small renovation and interior company in two languages. It has
 * every kind of screen the admin builds: a routed collection with SEO fields, a relation and
 * images, a plain collection, a singleton, theme options and a form with attachments.
 */
export default defineConfig({
  site: { url: 'https://playground.example.test', name: 'Sample Renovation & Interiors' },
  locales: { default: 'en', available: ['en', 'vi'] },
  collections: [
    defineCollection('projects', {
      label: { en: 'Projects', vi: 'Dự án' },
      drafts: true,
      access: { read: 'public' },
      routes: { list: '/projects', item: '/projects/:slug' },
      fields: {
        title: text({
          required: true,
          localized: true,
          searchable: true,
          label: { en: 'Title', vi: 'Tiêu đề' },
        }),
        slug: slug({ localized: true, from: 'title', label: { en: 'Slug', vi: 'Đường dẫn' } }),
        summary: textarea({ localized: true, label: { en: 'Summary', vi: 'Tóm tắt' } }),
        category: relation('categories', { label: { en: 'Category', vi: 'Danh mục' } }),
        photos: images({ max: 12, label: { en: 'Photos', vi: 'Ảnh' } }),
        body: richText({ localized: true, label: { en: 'Story', vi: 'Câu chuyện' } }),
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
    defineSingleton('home', {
      label: { en: 'Home page', vi: 'Trang chủ' },
      drafts: true,
      access: { read: 'public' },
      fields: {
        headline: text({ localized: true, label: { en: 'Headline', vi: 'Tiêu đề chính' } }),
        intro: textarea({ localized: true, label: { en: 'Introduction', vi: 'Giới thiệu' } }),
      },
    }),
  ],
  forms: [
    defineForm('quote-request', {
      label: { en: 'Quote requests', vi: 'Yêu cầu báo giá' },
      turnstile: true,
      fields: {
        name: text({ required: true, label: { en: 'Name', vi: 'Họ tên' } }),
        phone: phone({ required: true, label: { en: 'Phone', vi: 'Số điện thoại' } }),
        message: textarea({ label: { en: 'What would you like done?', vi: 'Bạn cần làm gì?' } }),
        photos: attachments({ max: 3, label: { en: 'Photos', vi: 'Ảnh' } }),
      },
      statuses: {
        new: { en: 'New', vi: 'Mới' },
        contacted: { en: 'Contacted', vi: 'Đã liên hệ' },
        done: { en: 'Done', vi: 'Xong' },
      },
    }),
  ],
  theme,
  plugins: [],
})
