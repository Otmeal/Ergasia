import { IsISO8601 } from 'class-validator';

export class SegmentDto {
  @IsISO8601()
  startedAt!: string;

  @IsISO8601()
  endedAt!: string;
}
