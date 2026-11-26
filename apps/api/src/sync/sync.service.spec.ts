import { SyncService } from './sync.service';
import { PrismaService } from '../prisma/prisma.service';
import { TagsService } from '../tags/tags.service';
import { WorkBlocksService } from '../work-blocks/work-blocks.service';

describe('SyncService batching', () => {
  const receipt = { createMany: jest.fn() };
  const tx = { syncReceipt: receipt };
  const prisma = {
    $transaction: jest.fn((fn: (client: typeof tx) => Promise<unknown>) =>
      fn(tx),
    ),
    workBlockGroup: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const tags = { findAll: jest.fn().mockResolvedValue([]), remove: jest.fn() };
  const blocks = { findAll: jest.fn().mockResolvedValue([]) };
  const service = new SyncService(
    prisma as unknown as PrismaService,
    tags as unknown as TagsService,
    blocks as unknown as WorkBlocksService,
  );
  beforeEach(() => {
    jest.clearAllMocks();
  });
  const id = '6249c880-3626-4db3-883e-20f183793ca7';

  it('returns applied for a batch with an existing receipt without replaying changes', async () => {
    receipt.createMany.mockResolvedValue({ count: 0 });
    const result = await service.sync({
      operations: [
        {
          operationId: 'op',
          entity: 'workBlockBatch',
          action: 'update',
          recordId: id,
          payload: {
            changes: [{ entity: 'workBlock', action: 'delete', recordId: id }],
          },
        },
      ],
    });
    expect(result.results[0].status).toBe('applied');
    expect(receipt.createMany).toHaveBeenCalledWith({
      data: [{ operationId: 'op' }],
      skipDuplicates: true,
    });
  });

  it('leaves dependent edits pending and syncs independent edits after a failure', async () => {
    const otherId = '7fee4fa8-a73b-4772-b985-f9bc491b6fc3';
    tags.remove
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValue({ id: otherId });
    const result = await service.sync({
      strictOrder: true,
      operations: [
        { operationId: '1', entity: 'tag', action: 'delete', recordId: id },
        { operationId: '2', entity: 'tag', action: 'delete', recordId: id },
        {
          operationId: '3',
          entity: 'tag',
          action: 'delete',
          recordId: otherId,
        },
      ],
    });
    expect(
      result.results.map(({ operationId, status }) => ({
        operationId,
        status,
      })),
    ).toEqual([
      { operationId: '1', status: 'failed' },
      { operationId: '3', status: 'applied' },
    ]);
    expect(tags.remove).toHaveBeenCalledTimes(2);
    expect(result.workBlockGroups).toEqual([]);
  });
});
