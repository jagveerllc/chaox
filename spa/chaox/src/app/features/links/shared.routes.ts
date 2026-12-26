import type { Routes } from '@angular/router';
import { SECRET_LINK_PROVIDERS } from './secret-link';
import { SharedPage } from './shared.page';

export const sharedRoutes: Routes = [
  { path: '', component: SharedPage, providers: SECRET_LINK_PROVIDERS, title: 'Secret link' },
];
