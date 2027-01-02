import { Expose, plainToInstance } from 'class-transformer';
import { IsString, IsNotEmpty, IsNumber, IsOptional } from 'class-validator';

export interface ReadEatStockDto {
  type?: string | null;
  status?: string | null;
  available?: boolean | null;
  count?: number | null;
}

export interface ReadEatStickerDto {
  slug?: string | null;
  name?: string | null;
}

export interface ReadEatOtherFormatDto {
  id?: number | string;
  product_id?: number | string;
  type?: number | string | null;
  type_id?: number | string | null;
  format?: string | number | null;
  slug?: string | null;
  link?: string | null;
  price?: number | string | null;
  available?: boolean | null;
  in_stock?: boolean | null;
  stock?: ReadEatStockDto | null;
  isbn?: string | null;
  apple_id?: string | number | null;
  google_id?: string | number | null;
}

export class ReadEatResponseDto {
  products?: ReadEatBookDto[];

  public static arrayToInstance(data?: ReadEatBookDto[]): ReadEatBookDto[] {
    if (!Array.isArray(data)) {
      return [];
    }
    return plainToInstance(ReadEatBookDto, data);
  }
}

export class ReadEatBookDto {
  @IsOptional()
  id?: number | string;

  @IsOptional()
  product_id?: number | string;

  @Expose({ name: 'name' })
  @IsString()
  @IsNotEmpty()
  title: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  stickers?: ReadEatStickerDto[] | null;

  @IsOptional()
  @IsString()
  link?: string;

  @IsOptional()
  @IsString()
  slug?: string;

  @IsOptional()
  @IsString()
  author?: string | null;

  @IsOptional()
  @IsString()
  publisher?: string | null;

  @IsNumber()
  @IsNotEmpty()
  price: number;

  @IsOptional()
  type?: number | string | null;

  @IsOptional()
  type_id?: number | string | null;

  @IsOptional()
  format?: string | number | null;

  @IsOptional()
  apple_id?: string | number | null;

  @IsOptional()
  google_id?: string | number | null;

  @IsOptional()
  stock?: ReadEatStockDto | null;

  @IsOptional()
  available?: boolean | null;

  @IsOptional()
  in_stock?: boolean | null;

  @IsOptional()
  isbn?: string | null;

  @IsOptional()
  other_formats?: ReadEatOtherFormatDto[] | null;
}
