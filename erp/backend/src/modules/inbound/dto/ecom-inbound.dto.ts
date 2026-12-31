import { Transform } from 'class-transformer'
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator'

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value)
const trimUpper = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value
const numeric = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() !== '' ? Number(value) : value

export const ECOM_EXCEPTION_TYPES = [
  'mixed_box',
  'wrong_goods',
  'damaged',
  'empty_box',
  'label_damaged',
  'voided_arrival',
  'other',
] as const

export type EcomExceptionType = (typeof ECOM_EXCEPTION_TYPES)[number]

export class EcomReceiveBoxDto {
  @IsUUID('4', { message: '请提供有效的仓库操作标识，重新打开作业页面后重试' })
  clientRequestId!: string

  @Transform(trimUpper)
  @IsString()
  @MinLength(1, { message: '请扫描有效的外箱标' })
  @MaxLength(64)
  boxCode!: string

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: '请选择作业仓库' })
  @MaxLength(30)
  warehouseCode!: string
}

export class EcomScanCountDto {
  @Transform(trimUpper)
  @IsString()
  @MinLength(1, { message: '请扫描有效的外箱标' })
  @MaxLength(64)
  boxCode!: string

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: '请选择作业仓库' })
  @MaxLength(30)
  warehouseCode!: string

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  deviceId?: string

  @IsOptional()
  @IsBoolean()
  takeover?: boolean
}

export class EcomSaveCountDraftDto {
  @Transform(trim)
  @IsString()
  @MinLength(1, { message: '请选择作业仓库' })
  @MaxLength(30)
  warehouseCode!: string

  @IsOptional()
  @Transform(numeric)
  @IsInt({ message: '实收数量须为非负整数' })
  @Min(0)
  @Max(2147483647)
  countedQty?: number | null

  @IsOptional()
  @Transform(numeric)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '长度最多保留两位小数' })
  @Min(0.01, { message: '长度必须大于 0' })
  @Max(999999.99)
  lengthCm?: number | null

  @IsOptional()
  @Transform(numeric)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '宽度最多保留两位小数' })
  @Min(0.01, { message: '宽度必须大于 0' })
  @Max(999999.99)
  widthCm?: number | null

  @IsOptional()
  @Transform(numeric)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '高度最多保留两位小数' })
  @Min(0.01, { message: '高度必须大于 0' })
  @Max(999999.99)
  heightCm?: number | null

  @IsOptional()
  @IsBoolean()
  remeasure?: boolean

  @IsOptional()
  @IsIn(['qty', 'length', 'width', 'height', 'confirm'])
  currentStep?: string

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  deviceId?: string

  @IsOptional()
  @Transform(numeric)
  @IsInt()
  @Min(1)
  expectedCartonVersion?: number

  @IsOptional()
  @Transform(numeric)
  @IsInt()
  @Min(0)
  expectedDraftVersion?: number

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(50)
  clientSavedAt?: string
}

export class EcomConfirmCountDto {
  @IsUUID('4', { message: '请提供有效的仓库操作标识，重新打开作业页面后重试' })
  clientRequestId!: string

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: '请选择作业仓库' })
  @MaxLength(30)
  warehouseCode!: string

  @Transform(numeric)
  @IsInt({ message: '实收数量须为非负整数' })
  @Min(0, { message: '实收数量不能小于 0' })
  @Max(2147483647)
  actualQty!: number

  @IsOptional()
  @Transform(numeric)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '长度最多保留两位小数' })
  @Min(0.01, { message: '长度必须大于 0' })
  @Max(999999.99)
  lengthCm?: number

  @IsOptional()
  @Transform(numeric)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '宽度最多保留两位小数' })
  @Min(0.01, { message: '宽度必须大于 0' })
  @Max(999999.99)
  widthCm?: number

  @IsOptional()
  @Transform(numeric)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: '高度最多保留两位小数' })
  @Min(0.01, { message: '高度必须大于 0' })
  @Max(999999.99)
  heightCm?: number

  @IsOptional()
  @IsBoolean()
  remeasure?: boolean

  @IsOptional()
  @Transform(numeric)
  @IsInt()
  @Min(1)
  expectedVersion?: number

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  deviceId?: string
}

export class EcomScanPutawayDto {
  @Transform(trimUpper)
  @IsString()
  @MinLength(1, { message: '请扫描有效的外箱标' })
  @MaxLength(64)
  boxCode!: string

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: '请选择作业仓库' })
  @MaxLength(30)
  warehouseCode!: string
}

export class EcomPutawayBoxDto {
  @IsUUID('4', { message: '请提供有效的上架操作标识，重新打开作业页面后重试' })
  clientRequestId!: string

  @Transform(trimUpper)
  @IsString()
  @MinLength(1, { message: '请扫描有效的外箱标' })
  @MaxLength(64)
  boxCode!: string

  @Transform(trimUpper)
  @IsString()
  @MinLength(1, { message: '请扫描有效的库位编码' })
  @MaxLength(30)
  locationCode!: string

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: '请选择作业仓库' })
  @MaxLength(30)
  warehouseCode!: string

  @IsOptional()
  @Transform(numeric)
  @IsInt()
  @Min(1)
  expectedVersion?: number
}

export class EcomReportExceptionDto {
  @IsOptional()
  @IsUUID('4', { message: '请提供有效的操作标识' })
  clientRequestId?: string

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: '请选择作业仓库' })
  @MaxLength(30)
  warehouseCode!: string

  @IsIn(ECOM_EXCEPTION_TYPES, { message: '请选择有效的异常类型' })
  exceptionType!: EcomExceptionType

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  description?: string
}

export class EcomResolveExceptionDto {
  @IsOptional()
  @IsUUID('4', { message: '请提供有效的操作标识' })
  clientRequestId?: string

  @Transform(trim)
  @IsString()
  @MinLength(2, { message: '请填写至少2个字的异常处理说明' })
  @MaxLength(500)
  resolution!: string
}
