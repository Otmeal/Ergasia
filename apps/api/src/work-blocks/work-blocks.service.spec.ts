import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { WorkBlocksService } from './work-blocks.service';

describe('WorkBlocksService segments', () => {
  const base = {
    id: '1',
    title: 'test',
    notes: null,
    groupId: null,
    startedAt: new Date('2026-01-01T09:00:00Z'),
    endedAt: new Date('2026-01-01T10:00:00Z'),
    tags: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const prisma = {
    workBlock: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    tag: { count: jest.fn() },
  };
  const service = new WorkBlocksService(prisma as unknown as PrismaService);
  beforeEach(() => jest.resetAllMocks());

  it('normalizes legacy rows and permits endpoint edits', async () => {
    prisma.workBlock.findUnique.mockResolvedValue({ ...base, segments: null });
    prisma.workBlock.update.mockImplementation(
      ({ data }: { data: Partial<typeof base> }) => ({
        ...base,
        ...data,
      }),
    );
    const result = await service.update('1', {
      endedAt: '2026-01-01T11:00:00Z',
    });
    expect(result.segments).toEqual([
      {
        startedAt: '2026-01-01T09:00:00.000Z',
        endedAt: '2026-01-01T11:00:00.000Z',
      },
    ]);
  });

  it('sorts segments and derives outer endpoints', async () => {
    prisma.workBlock.create.mockImplementation(
      ({ data }: { data: Partial<typeof base> }) => ({
        ...base,
        ...data,
      }),
    );
    const result = await service.create({
      title: 'test',
      segments: [
        { startedAt: '2026-01-01T11:00:00Z', endedAt: '2026-01-01T12:00:00Z' },
        { startedAt: '2026-01-01T09:00:00Z', endedAt: '2026-01-01T10:00:00Z' },
      ],
    });
    expect(result.startedAt.toISOString()).toBe('2026-01-01T09:00:00.000Z');
    expect(result.endedAt.toISOString()).toBe('2026-01-01T12:00:00.000Z');
  });

  it('omits a block when the whole query range falls in a pause', async () => {
    prisma.workBlock.findMany.mockResolvedValue([
      {
        ...base,
        endedAt: new Date('2026-01-01T12:00:00Z'),
        segments: [
          {
            startedAt: '2026-01-01T09:00:00Z',
            endedAt: '2026-01-01T10:00:00Z',
          },
          {
            startedAt: '2026-01-01T11:00:00Z',
            endedAt: '2026-01-01T12:00:00Z',
          },
        ],
      },
    ]);
    await expect(
      service.findAll('2026-01-01T10:00:00Z', '2026-01-01T11:00:00Z'),
    ).resolves.toEqual([]);
    await expect(
      service.findAll('2026-01-01T10:00:00Z', '2026-01-01T11:01:00Z'),
    ).resolves.toHaveLength(1);
  });

  it('rejects overlap and endpoint edits of multiple segments', async () => {
    const segments = [
      { startedAt: '2026-01-01T09:00:00Z', endedAt: '2026-01-01T10:00:00Z' },
      { startedAt: '2026-01-01T09:30:00Z', endedAt: '2026-01-01T11:00:00Z' },
    ];
    await expect(
      service.create({ title: 'test', segments }),
    ).rejects.toBeInstanceOf(BadRequestException);
    prisma.workBlock.findUnique.mockResolvedValue({ ...base, segments });
    await expect(
      service.update('1', { endedAt: '2026-01-01T12:00:00Z' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
