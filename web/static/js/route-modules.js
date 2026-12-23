// Literal route loaders let the server fingerprint each deferred dependency.
export const loadTaxReview = () => import('./tax-review.js');
export const loadTaxImport = () => import('./tax-import.js');
export const loadRevenueChart = () => import('./revenue-chart.js');
export const loadGeometry = () => import('./geometry.js');
export const loadHallView = () => import('./hall-view.js');
export const loadHallEditor = () => import('./hall-editor.js');
export const loadPlanCore = () => import('./plan-core.js');
