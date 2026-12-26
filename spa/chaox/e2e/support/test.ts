import { test as base, expect, type APIRequestContext, type Page } from '@playwright/test';
import { getConfig, type PublicConfig } from './env';

export { expect };

/** A new simulation for a test, as POST /api/workspaces/{slug}/simulations takes it. */
export interface NewSimulation {
  sourceCode: string;
  name?: string;
  description?: string;
  paramsSchema?: object[];
  isPublic?: boolean;
}

/** Someone signed in at the stand-in for Accounts (test/e2e/README.md), with an empty Personal workspace. */
export class Person {
  constructor(
    readonly username: string,
    readonly name: string,
    readonly sub: string,
    /** Their Personal workspace: its address, and its ID in Accounts. */
    readonly slug: string,
    readonly workspaceId: string,
    /** The API with their token. */
    readonly api: APIRequestContext
  ) {}

  /** Creates a simulation in their Personal workspace, or in `workspace`, and returns its ID. */
  async createSimulation(simulation: NewSimulation, workspace = this.slug): Promise<string> {
    const response = await this.api.post(`/api/workspaces/${workspace}/simulations`, {
      data: { name: `e2e ${Date.now()}`, isPublic: false, ...simulation },
    });
    expect(response.ok(), await response.text()).toBeTruthy();
    return ((await response.json()) as { id: string }).id;
  }

  /** An API key for their Personal workspace, as an agent's Authorization header. */
  async apiKey(): Promise<{ Authorization: string }> {
    const response = await this.api.post(`/api/workspaces/${this.slug}/api-keys`, {
      data: { name: 'e2e', scopes: ['read', 'run', 'write'], expiresInDays: 1 },
    });
    expect(response.status(), await response.text()).toBe(201);
    return { Authorization: `Bearer ${((await response.json()) as { secret: string }).secret}` };
  }
}

/** What GET /test/usage says of a reservation or a record that the server made. */
export interface Usage {
  id: string;
  workspaceId: string;
  sub: string;
  meter: string;
  key: string;
  quantity: number;
  used: number | null;
  state: 'active' | 'committed' | 'released' | 'recorded';
}

/** What GET /test/emails says of an email the server asked Accounts to send. */
export interface Email {
  accountSub: string;
  subject: string;
  action: { label: string; url: string };
}

/** The stand-in's test API: what people do in the account center, and what the server asked of Accounts. */
export class Accounts {
  constructor(
    private readonly url: string,
    private readonly newContext: (options: object) => Promise<APIRequestContext>
  ) {}

  async call<T = unknown>(method: string, path: string, body?: object): Promise<T> {
    const response = await fetch(`${this.url}/test${path}`, {
      method,
      ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** A new person, signed in to the API. */
  async newPerson(): Promise<Person> {
    const made = await this.call<{
      username: string;
      name: string;
      sub: string;
      workspaces: { id: string; slug: string }[];
    }>('POST', '/people', {});
    const [personal] = made.workspaces;
    const api = await this.signIn(made.username);
    return new Person(made.username, made.name, made.sub, personal!.slug, personal!.id, api);
  }

  /** The API with a new token of theirs, which carries their workspaces, roles and plans as they are now. */
  async signIn(username: string): Promise<APIRequestContext> {
    const { access_token } = await this.tokens(username);
    return this.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${access_token}` } });
  }

  tokens(username: string): Promise<Tokens> {
    return this.call('POST', `/people/${username}/tokens`);
  }

  /** An assistant that `person` connected to their Personal workspace, as its Authorization header. */
  async assistant(person: Person, resource: string): Promise<{ Authorization: string }> {
    const { token } = await this.call<{ token: string }>('POST', '/connections', {
      who: person.username,
      workspaceId: person.workspaceId,
      scope: 'chaox.read chaox.run',
      resource,
    });
    return { Authorization: `Bearer ${token}` };
  }

  /** What the server reserved and charged for a workspace, oldest first. */
  async usage(workspaceId: string): Promise<Usage[]> {
    return (await this.call<Usage[]>('GET', '/usage')).filter((u) => u.workspaceId === workspaceId);
  }

  /** The emails the server had sent to a person. */
  async emails(sub: string): Promise<Email[]> {
    return (await this.call<Email[]>('GET', '/emails')).filter((e) => e.accountSub === sub);
  }
}

interface Tokens {
  access_token: string;
  id_token: string;
  refresh_token: string;
  token_type: string;
  scope: string;
  expires_in: number;
}

interface Fixtures {
  /** false: the browser is a visitor's. `request` and `person` still have their own person. */
  signedIn: boolean;
  config: PublicConfig;
  accounts: Accounts;
  person: Person;
  /** A page of someone who isn't signed in, next to the person's own. */
  visitor: Page;
}

/**
 * Every test has a person of its own: the browser starts signed in as them, and `request` carries their token. So
 * tests share no data, can run at the same time and need no cleaning up.
 */
export const test = base.extend<Fixtures>({
  signedIn: [true, { option: true }],

  config: async ({ playwright, baseURL }, use) => {
    const anonymous = await playwright.request.newContext({ baseURL });
    await use(await getConfig(anonymous));
    await anonymous.dispose();
  },

  accounts: async ({ config, playwright, baseURL }, use) => {
    const newContext = (options: object) => playwright.request.newContext({ baseURL, ...options });
    await use(new Accounts(config.signIn.authority, newContext));
  },

  person: async ({ accounts }, use) => {
    await use(await accounts.newPerson());
  },

  request: async ({ person }, use) => {
    await use(person.api);
  },

  // Without a storageState of its own a new context would start signed in as the person.
  visitor: async ({ browser }, use) => {
    const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
    await use(await context.newPage());
    await context.close();
  },

  storageState: async ({ signedIn, config, accounts, person, baseURL }, use) => {
    await use(
      signedIn ? session(config, await accounts.tokens(person.username), baseURL!) : undefined
    );
  },
});

/** The browser's storage after a sign-in: where oidc-client-ts keeps the tokens. */
function session(config: PublicConfig, tokens: Tokens, origin: string) {
  const { authority, clientId } = config.signIn;
  const profile = JSON.parse(Buffer.from(tokens.id_token.split('.')[1]!, 'base64url').toString());
  const value = {
    ...tokens,
    profile,
    expires_at: Math.floor(Date.now() / 1000) + tokens.expires_in,
  };
  return {
    cookies: [],
    origins: [
      {
        origin,
        localStorage: [
          { name: `oidc.user:${authority}:${clientId}`, value: JSON.stringify(value) },
        ],
      },
    ],
  };
}

/** Signs in through the pages, as a person would; the browser comes back to where it was going. */
export async function signInOnPage(page: Page, username: string): Promise<void> {
  await page.getByRole('button', { name: 'Sign in', exact: true }).first().click();
  await page.getByLabel('Username').fill(username);
  await page.getByRole('button', { name: 'Sign in' }).click();
}
