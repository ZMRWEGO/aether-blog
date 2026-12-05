/* global hexo */
'use strict';

// Google Search Console 所有权验证：直接写入原始 HTML，避免依赖 JavaScript 动态注入。
hexo.extend.injector.register('head_begin', () => {
  return '<meta name="google-site-verification" content="UqVKFnek2l5KNQ0N5F4pB2YVkyHUjQ6npxKN3V2_bO4">';
}, 'default');
