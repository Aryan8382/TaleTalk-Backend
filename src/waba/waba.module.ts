import { Global, Module } from '@nestjs/common';
import { WabaService } from './waba.service';
import { WabaController } from './waba.controller';

@Global()
@Module({
  controllers: [WabaController],
  providers: [WabaService],
  exports: [WabaService],
})
export class WabaModule {}
