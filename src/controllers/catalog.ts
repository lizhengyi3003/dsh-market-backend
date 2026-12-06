import {Controller, Get, Inject, Param, Query} from '@nestjs/common';
import {ApiOperation, ApiParam, ApiQuery, ApiTags} from '@nestjs/swagger';

import {Catalog} from '../catalog.js';

@ApiTags('Catalog')
@Controller('api/v1')
export class CatalogController {
  constructor(@Inject(Catalog) private readonly catalog: Catalog) {}

  @Get('plugins')
  @ApiOperation({summary: 'Query the persistent local catalog'})
  @ApiQuery({name: 'keyword', required: false})
  @ApiQuery({name: 'tag', required: false})
  @ApiQuery({name: 'source_id', required: false})
  @ApiQuery({name: 'page', required: false, type: Number})
  @ApiQuery({name: 'page_size', required: false, type: Number})
  @ApiQuery({
    name: 'sort',
    required: false,
    enum: ['name', 'synced', 'relevance'],
  })
  list(@Query() query: unknown) {
    return this.catalog.list(query);
  }

  @Get('plugins/:id')
  @ApiParam({name: 'id', format: 'uuid'})
  detail(@Param('id') id: string) {
    return this.catalog.detail(id);
  }

  @Get('plugins/:id/versions')
  async versions(@Param('id') id: string) {
    return {items: (await this.catalog.detail(id)).versions};
  }

  @Get('tags')
  tags() {
    return this.catalog.tags();
  }

  @Get('sources')
  sources() {
    return this.catalog.sources();
  }

  @Get('stats')
  stats() {
    return this.catalog.stats();
  }
}
