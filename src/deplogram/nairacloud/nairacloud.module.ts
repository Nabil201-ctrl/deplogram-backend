import { Global, Module } from '@nestjs/common';

import { DatabaseService } from '../database/database.service.js';
import { INFRASTRUCTURE_EXECUTION_PORT } from '../infrastructure/infrastructure-execution.port.js';
import { NairaCloudControlPlaneClient } from '../infrastructure/nairacloud-control-plane.client.js';
import { NairaCloudDeploymentService } from '../infrastructure/nairacloud-deployment.service.js';
import { NairaCloudService } from './nairacloud.service.js';
import { NairaCloudController } from './nairacloud.controller.js';

@Global()
@Module({
  providers: [
    NairaCloudService,
    NairaCloudDeploymentService,
    NairaCloudControlPlaneClient,
    DatabaseService,
    { provide: INFRASTRUCTURE_EXECUTION_PORT, useExisting: NairaCloudControlPlaneClient },
  ],
  controllers: [NairaCloudController],
  exports: [NairaCloudService, NairaCloudDeploymentService, DatabaseService],
})
export class NairaCloudModule {}
