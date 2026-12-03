/* Inject PhotoSwipe lightbox and gallery restyle on post pages. */
'use strict';

hexo.extend.injector.register('head_end', () => {
  return [
    '<link rel="stylesheet" href="https://cdn.spring-smart.com/photoswipe/photoswipe.css">',
    '<link rel="stylesheet" href="/css/gallery-lightbox.css">'
  ].join('');
}, 'default');

hexo.extend.injector.register('bodyEnd', () => {
  return [
    '<script src="https://cdn.spring-smart.com/photoswipe/photoswipe.umd.min.js" defer></script>',
    '<script src="https://cdn.spring-smart.com/photoswipe/photoswipe-lightbox.umd.min.js" defer></script>',
    `<script>
(function () {
  function setup() {
    if (!window.PhotoSwipeLightbox || !window.PhotoSwipe) return;
    if (window.__pswpInit) return;
    if (!document.querySelector('.post-gallery img, .post-body img')) return;
    window.__pswpInit = true;
    var lb = new PhotoSwipeLightbox({
      gallery: '.post-gallery, .post-body',
      children: 'img',
      pswpModule: window.PhotoSwipe,
      bgOpacity: 0.94,
      showHideAnimationType: 'fade',
      imageClickAction: 'zoom',
      tapAction: 'toggle-controls',
      closeTitle: '关闭',
      zoomTitle: '缩放',
      arrowPrevTitle: '上一张',
      arrowNextTitle: '下一张'
    });
    // Read image data from the live DOM element at click time, so it still
    // works when the theme's JS re-renders the page after this script ran.
    lb.addFilter('domItemData', function (itemData, el) {
      if (el && el.tagName === 'IMG') {
        itemData.src = el.currentSrc || el.src;
        itemData.width = el.naturalWidth || 1600;
        itemData.height = el.naturalHeight || 1067;
        itemData.alt = el.alt || '';
      }
      return itemData;
    });
    lb.init();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setup);
  } else {
    setup();
  }
  window.addEventListener('load', setup);
})();
</script>`
  ].join('');
}, 'default');
