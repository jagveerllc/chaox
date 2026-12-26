import type { ClassCopy, ClassInvitation, SimulationClass } from '@/api/types';

export function schoolClass(overrides: Partial<SimulationClass> = {}): SimulationClass {
  return {
    id: 'class-1',
    name: 'Physics 101',
    url: 'https://chaox.example/class#class-1.sig',
    versionId: 'v2',
    versionNumber: 2,
    copies: 0,
    closed: false,
    createdAtUtc: '2026-12-23T10:00:00Z',
    ...overrides,
  };
}

export function classCopy(overrides: Partial<ClassCopy> = {}): ClassCopy {
  return {
    id: 'link-1',
    simulationId: 'copy-1',
    student: { id: 'ws_sue', kind: 'person', handle: 'sue', name: 'Sue', picture: null },
    url: 'https://chaox.example/shared#link-1.sig',
    joinedAtUtc: '2026-12-23T10:00:00Z',
    savedAtUtc: '2026-12-23T10:00:00Z',
    ...overrides,
  };
}

export function invitation(overrides: Partial<ClassInvitation> = {}): ClassInvitation {
  return {
    name: 'Physics 101',
    simulation: 'Orbits',
    description: 'Two moons around a planet.',
    by: 'Mia',
    closed: false,
    copyId: null,
    room: null,
    ...overrides,
  };
}
