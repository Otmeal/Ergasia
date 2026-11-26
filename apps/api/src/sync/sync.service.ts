import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance, type ClassConstructor } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from '../prisma/prisma.service';
import { CreateTagDto } from '../tags/dto/create-tag.dto';
import { UpdateTagDto } from '../tags/dto/update-tag.dto';
import { TagsService } from '../tags/tags.service';
import { CreateWorkBlockDto } from '../work-blocks/dto/create-work-block.dto';
import { UpdateWorkBlockDto } from '../work-blocks/dto/update-work-block.dto';
import { WorkBlocksService } from '../work-blocks/work-blocks.service';
import { CreateGroupDto, UpdateGroupDto } from './dto/group.dto';
import {
  SyncOperationDto,
  SyncRequestDto,
  type SyncAction,
  type SyncEntity,
} from './dto/sync.dto';

type SyncResultStatus = 'applied' | 'failed';

type SyncOperationResult = {
  operationId: string;
  entity: SyncEntity;
  action: SyncAction;
  recordId: string;
  status: SyncResultStatus;
  message?: string;
  record?: unknown;
};

@Injectable()
export class SyncService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tagsService: TagsService,
    private readonly workBlocksService: WorkBlocksService,
  ) {}

  async sync(dto: SyncRequestDto) {
    const results: SyncOperationResult[] = [];
    const waitingFor = new Set<string>();

    for (const operation of dto.operations) {
      const keys = dto.strictOrder ? this.operationKeys(operation) : [];
      if (keys.some(({ uses }) => uses.some((key) => waitingFor.has(key)))) {
        for (const { record } of keys) waitingFor.add(record);
        continue;
      }
      try {
        const record = await this.applyOperation(operation);
        results.push(this.toResult(operation, 'applied', record));
      } catch (error) {
        results.push(
          this.toResult(
            operation,
            'failed',
            undefined,
            this.getErrorMessage(error),
          ),
        );
        for (const { record } of keys) waitingFor.add(record);
      }
    }

    const [workBlocks, tags, workBlockGroups] = await Promise.all([
      this.workBlocksService.findAll(),
      this.tagsService.findAll(),
      this.prisma.workBlockGroup.findMany({
        include: { tags: { orderBy: { name: 'asc' } } },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    return {
      results,
      workBlocks,
      tags,
      workBlockGroups,
      serverTime: new Date().toISOString(),
    };
  }

  private operationKeys(operation: SyncOperationDto) {
    const changes: unknown[] =
      operation.entity === 'workBlockBatch'
        ? Array.isArray(operation.payload?.changes)
          ? operation.payload.changes
          : []
        : [operation];
    return changes.flatMap((change) => {
      if (
        !change ||
        typeof change !== 'object' ||
        !('entity' in change) ||
        !('recordId' in change) ||
        typeof change.recordId !== 'string'
      )
        return [];
      const record = `${String(change.entity)}:${change.recordId}`;
      const uses = [record];
      if (
        'payload' in change &&
        change.payload &&
        typeof change.payload === 'object'
      ) {
        if (
          'groupId' in change.payload &&
          typeof change.payload.groupId === 'string'
        ) {
          uses.push(`workBlockGroup:${change.payload.groupId}`);
        }
        if (
          'tagIds' in change.payload &&
          Array.isArray(change.payload.tagIds)
        ) {
          for (const id of change.payload.tagIds)
            if (typeof id === 'string') uses.push(`tag:${id}`);
        }
      }
      return [{ record, uses }];
    });
  }

  private applyOperation(operation: SyncOperationDto): Promise<unknown> {
    if (operation.entity === 'workBlockBatch')
      return this.applyBatch(operation);
    if (operation.entity === 'tag') {
      return this.applyTagOperation(operation);
    }

    return this.applyWorkBlockOperation(operation);
  }

  private async applyTagOperation(
    operation: SyncOperationDto,
  ): Promise<unknown> {
    if (operation.action === 'delete') {
      try {
        return await this.tagsService.remove(operation.recordId);
      } catch (error) {
        if (error instanceof NotFoundException) {
          return { id: operation.recordId };
        }

        throw error;
      }
    }

    if (operation.action === 'create') {
      const dto = await this.toDto(CreateTagDto, {
        ...this.requirePayload(operation),
        id: operation.recordId,
      });
      const existing = await this.prisma.tag.findUnique({
        where: { id: operation.recordId },
        select: { id: true },
      });

      if (existing) {
        return this.tagsService.update(operation.recordId, {
          name: dto.name,
          color: dto.color,
        });
      }

      return this.tagsService.create(dto);
    }

    const dto = await this.toDto(UpdateTagDto, this.requirePayload(operation));
    return this.tagsService.update(operation.recordId, dto);
  }

  private async applyWorkBlockOperation(
    operation: SyncOperationDto,
  ): Promise<unknown> {
    if (operation.action === 'delete') {
      try {
        return await this.workBlocksService.remove(operation.recordId);
      } catch (error) {
        if (error instanceof NotFoundException) {
          return { id: operation.recordId };
        }

        throw error;
      }
    }

    if (operation.action === 'create') {
      const dto = await this.toDto(CreateWorkBlockDto, {
        ...this.requirePayload(operation),
        id: operation.recordId,
      });
      const existing = await this.prisma.workBlock.findUnique({
        where: { id: operation.recordId },
        select: { id: true },
      });

      if (existing) {
        return this.workBlocksService.update(operation.recordId, {
          title: dto.title,
          notes: dto.notes,
          startedAt: dto.startedAt,
          endedAt: dto.endedAt,
          tagIds: dto.tagIds,
          segments: dto.segments,
          groupId: dto.groupId,
        });
      }

      return this.workBlocksService.create(dto);
    }

    const dto = await this.toDto(
      UpdateWorkBlockDto,
      this.requirePayload(operation),
    );
    return this.workBlocksService.update(operation.recordId, dto);
  }

  private async applyBatch(operation: SyncOperationDto): Promise<unknown> {
    if (operation.action !== 'update')
      throw new BadRequestException('Batch action must be update.');
    const payload = this.requirePayload(operation);
    if (
      Object.keys(payload).some((key) => key !== 'changes') ||
      !Array.isArray(payload.changes) ||
      !payload.changes.length
    ) {
      throw new BadRequestException('Batch changes must be a nonempty array.');
    }
    // A receipt and every change commit together, so a retry cannot replay an applied batch.
    return this.prisma.$transaction(async (tx) => {
      const receipt = await tx.syncReceipt.createMany({
        data: [{ operationId: operation.operationId }],
        skipDuplicates: true,
      });
      if (!receipt.count) return { id: operation.recordId };
      const blocks = new WorkBlocksService(tx as PrismaService);
      for (const raw of payload.changes as unknown[]) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw))
          throw new BadRequestException('Invalid batch change.');
        const change = raw as Record<string, unknown>;
        if (
          Object.keys(change).some(
            (key) => !['entity', 'action', 'recordId', 'payload'].includes(key),
          ) ||
          !['workBlock', 'workBlockGroup'].includes(String(change.entity)) ||
          !['create', 'update', 'delete'].includes(String(change.action)) ||
          typeof change.recordId !== 'string'
        )
          throw new BadRequestException('Invalid batch change.');
        const validation = await this.toDto(SyncOperationDto, {
          operationId: operation.operationId,
          entity: 'workBlock',
          action: change.action,
          recordId: change.recordId,
          ...(change.payload === undefined ? {} : { payload: change.payload }),
        });
        if (change.entity === 'workBlock') {
          if (validation.action === 'delete') {
            try {
              await blocks.remove(validation.recordId);
            } catch (error) {
              if (!(error instanceof NotFoundException)) throw error;
            }
          } else if (validation.action === 'create') {
            const dto = await this.toDto(CreateWorkBlockDto, {
              ...this.requirePayload(validation),
              id: validation.recordId,
            });
            await blocks.create(dto);
          } else {
            const dto = await this.toDto(
              UpdateWorkBlockDto,
              this.requirePayload(validation),
            );
            await blocks.update(validation.recordId, dto);
          }
        } else {
          const id = validation.recordId;
          if (validation.action === 'delete') {
            await tx.workBlockGroup.deleteMany({ where: { id } });
          } else {
            const dto =
              validation.action === 'create'
                ? await this.toDto(
                    CreateGroupDto,
                    this.requirePayload(validation),
                  )
                : await this.toDto(
                    UpdateGroupDto,
                    this.requirePayload(validation),
                  );
            if (dto.title !== undefined && !dto.title.trim())
              throw new BadRequestException('title cannot be empty.');
            const tagIds =
              dto.tagIds === undefined ? undefined : [...new Set(dto.tagIds)];
            if (
              tagIds &&
              (await tx.tag.count({ where: { id: { in: tagIds } } })) !==
                tagIds.length
            )
              throw new BadRequestException('One or more tags do not exist.');
            const data = {
              ...(dto.title !== undefined ? { title: dto.title.trim() } : {}),
              ...(dto.notes !== undefined
                ? { notes: dto.notes?.trim() || null }
                : {}),
              ...(tagIds !== undefined
                ? { tags: { set: tagIds.map((tagId) => ({ id: tagId })) } }
                : {}),
            };
            if (validation.action === 'create') {
              await tx.workBlockGroup.create({
                data: {
                  id,
                  title: dto.title!.trim(),
                  notes: dto.notes?.trim() || null,
                  tags: {
                    connect: (tagIds ?? []).map((tagId) => ({ id: tagId })),
                  },
                },
              });
            } else {
              await tx.workBlockGroup.update({ where: { id }, data });
            }
          }
        }
      }
      return { id: operation.recordId };
    });
  }

  private requirePayload(operation: SyncOperationDto): Record<string, unknown> {
    if (!operation.payload) {
      throw new BadRequestException('payload is required.');
    }

    return operation.payload;
  }

  private async toDto<T extends object>(
    dtoClass: ClassConstructor<T>,
    payload: Record<string, unknown>,
  ): Promise<T> {
    const dto = plainToInstance(dtoClass, payload);
    const errors = await validate(dto, {
      forbidNonWhitelisted: true,
      forbidUnknownValues: true,
      whitelist: true,
    });

    if (errors.length > 0) {
      const messages = errors
        .flatMap((error) => Object.values(error.constraints ?? {}))
        .filter((message) => message.length > 0);

      throw new BadRequestException(
        messages.join(' ') || 'Invalid sync payload.',
      );
    }

    return dto;
  }

  private toResult(
    operation: SyncOperationDto,
    status: SyncResultStatus,
    record?: unknown,
    message?: string,
  ): SyncOperationResult {
    return {
      operationId: operation.operationId,
      entity: operation.entity,
      action: operation.action,
      recordId: operation.recordId,
      status,
      ...(message ? { message } : {}),
      ...(record ? { record } : {}),
    };
  }

  private getErrorMessage(error: unknown): string {
    if (error instanceof HttpException) {
      const response = error.getResponse();

      if (typeof response === 'string') {
        return response;
      }

      if (typeof response === 'object' && response && 'message' in response) {
        const message = response.message;

        if (Array.isArray(message)) {
          return message.join(' ');
        }

        if (typeof message === 'string') {
          return message;
        }
      }
    }

    if (error instanceof Error) {
      return error.message;
    }

    return 'Sync operation failed.';
  }
}
