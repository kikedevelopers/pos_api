import { PickType } from '@nestjs/swagger';

import { CreateTagDto } from './create-tag.dto';

/** Solo se renombra: el ámbito de una etiqueta no cambia. */
export class UpdateTagDto extends PickType(CreateTagDto, ['name'] as const) {}
