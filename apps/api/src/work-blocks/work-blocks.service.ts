import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateWorkBlockDto } from './dto/create-work-block.dto';
import { UpdateWorkBlockDto } from './dto/update-work-block.dto';

const includeTags = {
  tags: {
    orderBy: {
      name: 'asc' as const,
    },
  },
};

@Injectable()
export class WorkBlocksService {
  constructor(private readonly prisma: PrismaService) {}

  async findAll(from?: string, to?: string) {
    const fromDate = from ? this.parseDate(from, 'from') : undefined;
    const toDate = to ? this.parseDate(to, 'to') : undefined;

    const blocks = await this.prisma.workBlock.findMany({
      where: this.buildRangeFilter(fromDate, toDate),
      include: includeTags,
      orderBy: [{ startedAt: 'asc' }, { createdAt: 'asc' }],
    });
    const normalized = blocks.map((block) => this.normalizeBlock(block));
    if (!fromDate || !toDate) return normalized;
    return normalized.filter((block) =>
      block.segments.some(
        (segment) =>
          Date.parse(segment.startedAt) < toDate.getTime() &&
          Date.parse(segment.endedAt) > fromDate.getTime(),
      ),
    );
  }

  async findOne(id: string) {
    const workBlock = await this.prisma.workBlock.findUnique({
      where: { id },
      include: includeTags,
    });

    if (!workBlock) {
      throw new NotFoundException('Work block not found.');
    }

    return this.normalizeBlock(workBlock);
  }

  async create(dto: CreateWorkBlockDto) {
    const segments = this.normalizeSegments(
      dto.segments ?? [{ startedAt: dto.startedAt, endedAt: dto.endedAt }],
    );
    const startedAt = new Date(segments[0].startedAt);
    const endedAt = new Date(segments[segments.length - 1].endedAt);

    const tagIds = this.uniqueTagIds(dto.tagIds);
    await this.assertTagsExist(tagIds);

    const block = await this.prisma.workBlock.create({
      data: {
        ...(dto.id ? { id: dto.id } : {}),
        title: this.normalizeRequiredText(dto.title, 'title'),
        notes: this.normalizeOptionalText(dto.notes),
        startedAt,
        endedAt,
        segments,
        groupId: dto.groupId ?? null,
        tags: {
          connect: tagIds.map((id) => ({ id })),
        },
      },
      include: includeTags,
    });
    return this.normalizeBlock(block);
  }

  async update(id: string, dto: UpdateWorkBlockDto) {
    const current = await this.findOne(id);
    const changingTimes =
      dto.startedAt !== undefined || dto.endedAt !== undefined;
    if (!dto.segments && changingTimes && current.segments.length !== 1) {
      throw new BadRequestException(
        'Cannot update endpoints of a multi-segment work block.',
      );
    }
    const segments = dto.segments
      ? this.normalizeSegments(dto.segments)
      : changingTimes
        ? this.normalizeSegments([
            {
              startedAt: dto.startedAt ?? current.segments[0].startedAt,
              endedAt: dto.endedAt ?? current.segments[0].endedAt,
            },
          ])
        : current.segments;
    const startedAt = new Date(segments[0].startedAt);
    const endedAt = new Date(segments[segments.length - 1].endedAt);

    const tagIds =
      dto.tagIds === undefined ? undefined : this.uniqueTagIds(dto.tagIds);
    if (tagIds) {
      await this.assertTagsExist(tagIds);
    }

    const block = await this.prisma.workBlock.update({
      where: { id },
      data: {
        ...(dto.title !== undefined
          ? { title: this.normalizeRequiredText(dto.title, 'title') }
          : {}),
        ...(dto.notes !== undefined
          ? { notes: this.normalizeOptionalText(dto.notes) }
          : {}),
        ...(dto.segments !== undefined || changingTimes
          ? { startedAt, endedAt, segments }
          : {}),
        ...(dto.groupId !== undefined ? { groupId: dto.groupId } : {}),
        ...(tagIds !== undefined
          ? { tags: { set: tagIds.map((tagId) => ({ id: tagId })) } }
          : {}),
      },
      include: includeTags,
    });
    return this.normalizeBlock(block);
  }

  async remove(id: string) {
    await this.findOne(id);
    await this.prisma.workBlock.delete({ where: { id } });
    return { id };
  }

  private normalizeSegments(input: { startedAt?: string; endedAt?: string }[]) {
    if (!input.length)
      throw new BadRequestException('At least one segment is required.');
    const segments = input
      .map((segment) => {
        if (!segment.startedAt || !segment.endedAt)
          throw new BadRequestException('Segment endpoints are required.');
        const start = this.parseDate(segment.startedAt, 'startedAt');
        const end = this.parseDate(segment.endedAt, 'endedAt');
        this.assertValidRange(start, end);
        return { startedAt: start.toISOString(), endedAt: end.toISOString() };
      })
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    for (let i = 1; i < segments.length; i++) {
      if (segments[i].startedAt < segments[i - 1].endedAt)
        throw new BadRequestException('Segments cannot overlap.');
    }
    return segments;
  }

  private normalizeBlock<
    T extends { segments: unknown; startedAt: Date; endedAt: Date },
  >(block: T) {
    const segments = Array.isArray(block.segments)
      ? (block.segments as { startedAt: string; endedAt: string }[])
      : [
          {
            startedAt: block.startedAt.toISOString(),
            endedAt: block.endedAt.toISOString(),
          },
        ];
    return { ...block, segments };
  }

  private buildRangeFilter(fromDate?: Date, toDate?: Date) {
    if (fromDate && toDate) {
      return {
        startedAt: { lt: toDate },
        endedAt: { gt: fromDate },
      };
    }

    if (fromDate) {
      return { endedAt: { gte: fromDate } };
    }

    if (toDate) {
      return { startedAt: { lte: toDate } };
    }

    return {};
  }

  private parseDate(value: string, field: string): Date {
    const date = new Date(value);

    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException(`${field} must be a valid date.`);
    }

    return date;
  }

  private assertValidRange(startedAt: Date, endedAt: Date): void {
    if (endedAt <= startedAt) {
      throw new BadRequestException('endedAt must be after startedAt.');
    }
  }

  private async assertTagsExist(tagIds: string[]): Promise<void> {
    if (tagIds.length === 0) {
      return;
    }

    const count = await this.prisma.tag.count({
      where: {
        id: {
          in: tagIds,
        },
      },
    });

    if (count !== tagIds.length) {
      throw new BadRequestException('One or more tags do not exist.');
    }
  }

  private normalizeOptionalText(value?: string): string | null {
    if (value == null) {
      return null;
    }

    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private normalizeRequiredText(value: string, field: string): string {
    const trimmed = value.trim();

    if (!trimmed) {
      throw new BadRequestException(`${field} cannot be empty.`);
    }

    return trimmed;
  }

  private uniqueTagIds(tagIds?: string[]): string[] {
    return Array.from(new Set(tagIds ?? []));
  }
}
