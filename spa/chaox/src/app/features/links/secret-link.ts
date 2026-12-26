import {
  type HttpInterceptorFn,
  provideHttpClient,
  withInterceptors,
  withRequestsMadeViaParent,
} from '@angular/common/http';
import {
  type EnvironmentProviders,
  Injectable,
  type Provider,
  inject,
  signal,
} from '@angular/core';
import { ApiService } from '@/core/services/api.service';
import { SimulationStore } from '@/core/stores';
import { DataFileCache } from '@/features/data-files/data-file-cache';
import { RunExporter } from '@/features/simulations/run-export';

/** What opens a secret link: the part of its address after `#`, which browsers send to nobody. */
@Injectable()
export class OpenedLink {
  readonly key = signal<string | null>(null);
}

const HEADER = 'X-Chaox-Link';

const sendLink: HttpInterceptorFn = (request, next) => {
  const key = inject(OpenedLink).key();
  // A guide on the page of a secret link shows runs that have links of their own.
  return next(
    key && !request.headers.has(HEADER) ? request.clone({ setHeaders: { [HEADER]: key } }) : request
  );
};

/**
 * For what a secret link opens, on its own page or in a guide. The services that ask the API are its own there: they
 * send the link along, and the rest of the app never does.
 */
export const SECRET_LINK_PROVIDERS: (Provider | EnvironmentProviders)[] = [
  OpenedLink,
  provideHttpClient(withRequestsMadeViaParent(), withInterceptors([sendLink])),
  ApiService,
  DataFileCache,
  RunExporter,
  SimulationStore,
];
