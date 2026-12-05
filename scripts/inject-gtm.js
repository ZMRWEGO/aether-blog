/* global hexo */
'use strict';

// 在全站页面的 <head> 开头加载 Google Tag Manager，避免直接修改主题文件。
hexo.extend.injector.register('head_begin', () => {
  return `
<script async src="https://www.googletagmanager.com/gtm.js?id=GTM-M5FMKCTT"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
</script>`.trim();
}, 'default');
