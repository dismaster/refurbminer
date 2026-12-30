import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  Max,
} from 'class-validator';
import { Type } from 'class-transformer';

/** Miner name route param — flows into paths/commands, must be a safe token. */
export class MinerNameParamDto {
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, {
    message: 'miner must match /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/',
  })
  miner: string;
}

/** minerId route param. */
export class MinerIdParamDto {
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, {
    message: 'minerId must match /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/',
  })
  minerId: string;
}

/** actionId route param. */
export class ActionIdParamDto {
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/, {
    message: 'actionId must match /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/',
  })
  actionId: string;
}

/** Query params for GET /logs. */
export class LogsQueryDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  @IsOptional()
  limit?: number;
}

/** Body for POST /api/register-miner. */
export class RegisterMinerDto {
  @IsObject()
  metadata: Record<string, unknown>;

  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  minerIp: string;
}

/** Body for PUT /api/miner-actions/:actionId/complete. */
export class UpdateActionStatusDto {
  @IsIn(['IN_PROGRESS', 'COMPLETED', 'FAILED'])
  status: string;

  @IsString()
  @MaxLength(2000)
  @IsOptional()
  error?: string;
}
