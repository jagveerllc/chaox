import type { Routes } from '@angular/router';
import { SECRET_LINK_PROVIDERS } from '@/features/links/secret-link';
import { InvitationPage } from './invitation.page';

export const invitationRoutes: Routes = [
  { path: '', component: InvitationPage, providers: SECRET_LINK_PROVIDERS, title: 'Class' },
];
