import { Type } from 'class-transformer'
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator'
import { PaginationDto } from '../../../common/dto/pagination.dto'

export class FeeTemplateItemInputDto {
  @IsString()
  serviceType: string

  @IsBoolean()
  enabled: boolean

  @IsString()
  billingMode: string

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  unitPrice?: number | null

  @IsOptional()
  @IsString()
  @MaxLength(300)
  remark?: string | null
}

export class UpsertFeeTemplateDto {
  @IsString()
  @MaxLength(120)
  templateName: string

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  customerId?: number | null

  @IsString()
  @MaxLength(30)
  warehouseCode: string

  @IsOptional()
  @IsString()
  @MaxLength(10)
  currency?: string

  @IsString()
  effectiveAt: string

  @IsOptional()
  @IsIn(['active', 'disabled'])
  status?: 'active' | 'disabled'

  @IsOptional()
  @IsString()
  @MaxLength(500)
  remark?: string | null

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FeeTemplateItemInputDto)
  items: FeeTemplateItemInputDto[]
}

export class UpdateFeeTemplateStatusDto {
  @IsIn(['active', 'disabled'])
  status: 'active' | 'disabled'
}

export class FeeTemplateQueryDto extends PaginationDto {
  @IsOptional() @IsString() warehouseCode?: string
  @IsOptional() @IsString() status?: string
  @IsOptional() @Type(() => Number) @IsInt() customerId?: number
  @IsOptional() @IsString() customerScope?: string // 'all_customers' | 'specific'
}

export class WorkOrderEstimateDto {
  @IsString()
  customerCode: string

  @IsString()
  warehouseCode: string

  @IsString()
  serviceType: string

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  applyQty?: number

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  skuCount?: number

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  durationMinutes?: number
}

export class CreateOmsWorkOrderItemDto {
  @IsOptional() @IsString() @MaxLength(60) sku?: string
  @IsOptional() @IsString() @MaxLength(300) productName?: string
  @IsOptional() @IsString() @MaxLength(50) locationCode?: string
  @IsOptional() @IsString() @MaxLength(80) boxNo?: string
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) applyQty?: number
  @IsOptional() @IsString() @MaxLength(500) remark?: string
}

export class StagedWorkOrderAttachmentDto {
  @IsString()
  @MaxLength(2000)
  token: string

  @IsOptional()
  @IsString()
  @MaxLength(30)
  scene?: string
}

export class CreateOmsWorkOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  clientRequestId?: string

  @IsString()
  customerCode: string

  @IsString()
  @MaxLength(30)
  warehouseCode: string

  @IsString()
  @MaxLength(30)
  serviceType: string

  @IsOptional()
  @IsIn(['inbound', 'outbound', 'order', ''])
  refType?: string

  @IsOptional()
  @IsString()
  @MaxLength(80)
  refNo?: string

  @IsOptional()
  @IsString()
  @MaxLength(60)
  sku?: string

  @IsOptional()
  @IsString()
  @MaxLength(80)
  boxNo?: string

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  applyQty?: number

  @IsOptional()
  @IsObject()
  servicePayload?: Record<string, unknown>

  @IsOptional()
  @IsString()
  customerRemark?: string

  @IsOptional()
  @IsString()
  @MaxLength(80)
  createdByOmsUser?: string

  @IsOptional()
  @IsBoolean()
  hasPendingLabelUpload?: boolean

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => StagedWorkOrderAttachmentDto)
  stagedAttachments?: StagedWorkOrderAttachmentDto[]

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => CreateOmsWorkOrderItemDto)
  items?: CreateOmsWorkOrderItemDto[]
}

export class WorkOrderQueryDto extends PaginationDto {
  @IsOptional() @IsString() workOrderNo?: string
  @IsOptional() @IsString() serviceType?: string
  @IsOptional() @IsString() status?: string
  @IsOptional() @IsString() warehouseCode?: string
  @IsOptional() @IsString() customerCode?: string
  @IsOptional() @Type(() => Number) @IsInt() customerId?: number
  @IsOptional() @IsString() refOrSku?: string
  @IsOptional() @IsString() dateFrom?: string
  @IsOptional() @IsString() dateTo?: string
}

export class AssignWorkOrderDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  assigneeId: number

  @IsOptional()
  @IsBoolean()
  startImmediately?: boolean

  @IsOptional()
  @IsString()
  @MaxLength(300)
  remark?: string
}

export class ClaimWorkOrderDto {
  @IsOptional()
  @IsBoolean()
  startImmediately?: boolean

  @IsOptional()
  @IsString()
  @MaxLength(300)
  remark?: string
}

export class UpdateWorkOrderProgressDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  actualQty?: number | null

  @IsOptional()
  @IsString()
  resultSummary?: string

  @IsOptional()
  @IsString()
  @MaxLength(200)
  checkResult?: string

  @IsOptional()
  @IsString()
  diffRemark?: string

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  durationMinutes?: number | null
}

export class CompleteWorkOrderDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  actualQty?: number | null

  @IsOptional()
  @IsString()
  resultSummary?: string

  @IsOptional()
  @IsString()
  @MaxLength(200)
  checkResult?: string

  @IsOptional()
  @IsString()
  diffRemark?: string

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  durationMinutes?: number | null

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  manualQuoteAmount?: number | null

  @IsOptional()
  @IsString()
  @MaxLength(500)
  feeRemark?: string
}

export class RejectWorkOrderDto {
  @IsString()
  @MaxLength(500)
  reason: string
}
