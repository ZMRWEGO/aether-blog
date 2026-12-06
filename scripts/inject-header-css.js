/* global hexo */
'use strict';

// 注入自定义导航样式（仿 blog.naaln.com 的居中极简导航条）
hexo.extend.injector.register('head_end', () => {
  return '<link rel="stylesheet" href="/css/header-band.css">';
}, 'default');

// 关于页定制样式
hexo.extend.injector.register('head_end', () => {
  return '<link rel="stylesheet" href="/css/about.css">';
}, 'default');
