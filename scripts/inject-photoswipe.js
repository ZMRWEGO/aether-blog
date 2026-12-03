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
    var imgs = document.querySelectorAll('.post-gallery img, .post-body img');
    if (!imgs.length) return;
    window.__pswpInit = true;
    Array.prototype.forEach.call(imgs, function (img) {
      var fill = function () {
        if (!img.dataset.pswpWidth) {
          img.dataset.pswpWidth = img.naturalWidth || 1600;
          img.dataset.pswpHeight = img.naturalHeight || 1067;
        }
      };
      if (img.complete && img.naturalWidth) fill();
      else img.addEventListener('load', fill);
    });
    var lb = new PhotoSwipeLightbox({
      gallery: '.post-gallery, .post-body',
      children: 'img',
      pswpModule: PhotoSwipe,
      bgOpacity: 0.94,
      showHideAnimationType: 'fade',
      imageClickAction: 'zoom',
      tapAction: 'toggle-controls',
      closeTitle: '关闭',
      zoomTitle: '缩放',
      arrowPrevTitle: '上一张',
      arrowNextTitle: '下一张'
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
