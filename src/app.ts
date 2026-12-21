import pinoHttp from 'pino-http';
import { randomUUID } from 'crypto';
import swaggerUi from 'swagger-ui-express';
import swaggerJsdoc from 'swagger-jsdoc';
import express from 'express';
import * as client from 'prom-client';
import { configureSecurity } from './infrastructure/http/securityMiddleware';
import { authMiddleware } from './infrastructure/http/authMiddleware';
import { mountAmgAuthMiddleware, amgRouter } from './infrastructure/sso/amgSso';
import { verifyControlCenterRequest } from './infrastructure/sso/controlCenterMetrics';
import { healthRouter } from './infrastructure/http/health';
import { errorHandler } from './infrastructure/http/errorHandler';
import logger from './infrastructure/logger/logger';
import config from '../config/env';
import clienteRoutes from './presentation/routes/clienteRoutes';
import vehiculoRoutes from './presentation/routes/vehiculoRoutes';
import rolRoutes from './presentation/routes/rolRoutes';
import usuarioRoutes from './presentation/routes/usuarioRoutes';
import mecanicoRoutes from './presentation/routes/mecanicoRoutes';
import piezaRoutes from './presentation/routes/piezaRoutes';
import detalleReparacionRoutes from './presentation/routes/detalleReparacionRoutes';
import facturaRoutes from './presentation/routes/facturaRoutes';
import reparacionRoutes from './presentation/routes/reparacionRoutes';
import servicioRoutes from './presentation/routes/servicioRoutes';
import ubicacionRoutes from './presentation/routes/ubicacionRoutes';
import 'reflect-metadata';

const app = express();

app.set('trust proxy', 1);

configureSecurity(app);

app.use(
  pinoHttp({
    logger,
    genReqId: () => randomUUID(),
    autoLogging: {
      ignore: (req) => req.url === '/health' || req.url === '/metrics',
    },
  }),
);

app.use(express.json());

function verifyCC(req: express.Request, res: express.Response, actionId?: string, body?: unknown) {
  const secret = process.env.CC_TALLER_METRICS_SECRET || process.env.AMG_CONTROL_CENTER_METRICS_SECRET;
  if (!verifyControlCenterRequest(req.query as Record<string, unknown>, 'taller', secret, actionId, body)) { res.status(403).end(); return false; }
  return true;
}
app.get('/api/control-center/v2/health', (req, res) => {
  if (!verifyCC(req,res)) return;
  res.json({version:2,product:'taller',status:'ok',generatedAt:new Date().toISOString()});
});
app.get('/api/control-center/v1/summary', async (req, res) => {
  if (!verifyCC(req,res)) return;
  try {
    const { prisma } = require('./infrastructure/db/prisma') as typeof import('./infrastructure/db/prisma');
    const [workshops, activeWorkshops, clients, repairs, users] = await Promise.all([
      prisma.empresa.count(), prisma.empresa.count({where:{activa:true}}), prisma.cliente.count(), prisma.reparacion.count(), prisma.usuario.count(),
    ]);
    res.json({status:'OK',slug:'taller',generatedAt:new Date().toISOString(),summary:{workshops,activeWorkshops,clients,repairs,users}});
  } catch { res.status(503).json({status:'DOWN'}); }
});
app.get('/api/control-center/v2/summary', async (req, res) => {
  if (!verifyCC(req,res)) return;
  try {
    const { prisma } = require('./infrastructure/db/prisma') as typeof import('./infrastructure/db/prisma');
    const [workshops, activeWorkshops, clients, repairs, users, openRepairs] = await Promise.all([
      prisma.empresa.count(), prisma.empresa.count({where:{activa:true}}), prisma.cliente.count(), prisma.reparacion.count(), prisma.usuario.count(), prisma.reparacion.count({where:{estado:{not:'completada'}} as any}).catch(()=>0),
    ]);
    res.json({version:2,contractVersion:2,product:'taller',installationId:'taller-default',environment:process.env.NODE_ENV==='production'?'production':'development',generatedAt:new Date().toISOString(),status:'ok',organizations:{provisioned:workshops,withData:null,active30d:null,linked:null,unlinked:null},metrics:[{key:'workshops.total',value:workshops,unit:'count',period:'all_time'},{key:'workshops.active',value:activeWorkshops,unit:'count',period:'all_time'},{key:'users.total',value:users,unit:'count',period:'all_time'},{key:'clients.total',value:clients,unit:'count',period:'all_time'},{key:'repairs.total',value:repairs,unit:'count',period:'all_time'},{key:'repairs.open',value:openRepairs,unit:'count',period:'current'}],capabilities:['summary','organizations','sections'],sections:['overview','workshops']});
  } catch { res.status(503).json({status:'degraded',version:2,product:'taller'}); }
});
app.get('/api/control-center/v2/organizations', async (req, res) => {
  if (!verifyCC(req,res)) return;
  try {
    const { prisma } = require('./infrastructure/db/prisma') as typeof import('./infrastructure/db/prisma');
    const limit=Math.min(200,Math.max(1,Number(req.query?.limit||50)||50));
    const cursor=Math.max(0,Number(req.query?.cursor||0)||0);
    const [total,empresas] = await Promise.all([
      prisma.empresa.count(),
      prisma.empresa.findMany({select:{id:true,nombre:true,activa:true,plan:true,ssoOrgId:true,createdAt:true,updatedAt:true,_count:{select:{usuarios:true,clientes:true,reparaciones:true}}},orderBy:{id:'asc'},skip:cursor,take:limit}),
    ]);
    const items=empresas.map((e:any)=>({localOrgId:String(e.id),coreOrgId:e.ssoOrgId||null,status:e.activa?'active':'inactive',lastBusinessActivityAt:e.updatedAt||e.createdAt||null,metrics:{users:e._count?.usuarios||0,clients:e._count?.clientes||0,repairs:e._count?.reparaciones||0},plan:e.plan||null}));
    const next=cursor+limit < total ? String(cursor+limit) : null;
    res.json({version:2,product:'taller',generatedAt:new Date().toISOString(),items,total,limit,offset:cursor,nextCursor:next});
  } catch { res.status(503).json({status:'degraded',version:2,product:'taller'}); }
});
app.get('/api/control-center/v2/usage', async (req, res) => {
  if (!verifyCC(req,res)) return;
  try {
    const { prisma } = require('./infrastructure/db/prisma') as typeof import('./infrastructure/db/prisma');
    const since = new Date(Date.now()-90*24*60*60*1000);
    const rows = await prisma.reparacion.findMany({where:{createdAt:{gte:since}},select:{createdAt:true},take:5000}).catch(()=>[]);
    const map = new Map<string,number>();
    for(const r of rows as any[]){ const d=r.createdAt?new Date(r.createdAt).toISOString().slice(0,10):null; if(!d) continue; map.set(d,(map.get(d)||0)+1); }
    const series=[...map.entries()].sort((a,b)=>a[0].localeCompare(b[0])).map(([date,value])=>({date,value,unit:'count'}));
    res.json({version:2,product:'taller',generatedAt:new Date().toISOString(),window:'last_90_days',series,coverage:series.length?'repairs_created_at':'none'});
  } catch { res.status(503).json({status:'degraded',version:2,product:'taller'}); }
});
app.get('/api/control-center/v2/sections/:sectionId', async (req, res) => {
  if (!verifyCC(req,res)) return;
  const sectionId = String(req.params.sectionId || '');
  if (!['overview','workshops'].includes(sectionId)) return res.status(404).json({status:'error',message:'Secci�n no registrada.'});
  try {
    const { prisma } = require('./infrastructure/db/prisma') as typeof import('./infrastructure/db/prisma');
    const base = {version:2,contractVersion:2,product:'taller',installationId:'taller-default',environment:process.env.NODE_ENV==='production'?'production':'development',generatedAt:new Date().toISOString(),sectionId};
    if (sectionId === 'overview') {
      const [workshops, activeWorkshops, clients, repairs, users, openRepairs] = await Promise.all([
        prisma.empresa.count(), prisma.empresa.count({where:{activa:true}}), prisma.cliente.count(), prisma.reparacion.count(), prisma.usuario.count(), prisma.reparacion.count({where:{estado:{not:'completada'}} as any}).catch(()=>0),
      ]);
      return res.json({...base,title:'Resumen de talleres',description:'Conteos agregados; sin datos de clientes ni reparaciones individuales.',coverage:'partial',blocks:[
        {id:'talleres-totales',kind:'kpi',metricKey:'workshops.total',value:workshops,unit:'count',period:'all_time',coverage:'measured'},
        {id:'talleres-activos',kind:'kpi',metricKey:'workshops.active',value:activeWorkshops,unit:'count',period:'current',coverage:'measured'},
        {id:'usuarios',kind:'kpi',metricKey:'users.total',value:users,unit:'count',period:'all_time',coverage:'measured'},
        {id:'reparaciones',kind:'kpi',metricKey:'repairs.total',value:repairs,unit:'count',period:'all_time',coverage:'measured'},
        {id:'reparaciones-abiertas',kind:'kpi',metricKey:'repairs.open',value:openRepairs,unit:'count',period:'current',coverage:'measured'},
        {id:'estado-talleres',kind:'distribution',items:[{label:'Activos',value:activeWorkshops,unit:'count'},{label:'Inactivos',value:Math.max(0,workshops-activeWorkshops),unit:'count'}],coverage:'measured'},
      ]});
    }
    const empresas = await prisma.empresa.findMany({select:{id:true,activa:true,plan:true,ssoOrgId:true,createdAt:true,updatedAt:true,_count:{select:{usuarios:true,clientes:true,reparaciones:true}}},orderBy:{id:'asc'},take:100});
    return res.json({...base,title:'Talleres',description:'Talleres locales vinculados a Core; conteos agregados por taller.',coverage:'partial',blocks:[
      {id:'talleres',kind:'table',columns:[{key:'localOrgId',label:'ID local'},{key:'coreOrgId',label:'ID Core'},{key:'status',label:'Estado'},{key:'plan',label:'Plan'},{key:'users',label:'Usuarios',unit:'count'},{key:'clients',label:'Clientes',unit:'count'},{key:'repairs',label:'Reparaciones',unit:'count'},{key:'lastBusinessActivityAt',label:'�ltima actividad'}],rows:empresas.map((e:any)=>({localOrgId:String(e.id),coreOrgId:e.ssoOrgId||null,status:e.activa?'active':'inactive',plan:e.plan||null,users:e._count?.usuarios||0,clients:e._count?.clientes||0,repairs:e._count?.reparaciones||0,lastBusinessActivityAt:e.updatedAt||e.createdAt||null})),coverage:'partial'},
    ]});
  } catch { res.status(503).json({status:'degraded',version:2,product:'taller'}); }
});
app.post('/api/control-center/v2/actions/:actionId', async (req, res) => {
  const actionId = String(req.params.actionId || '');
  if (!/^[a-z][a-z0-9._-]{2,63}$/.test(actionId)) return res.status(400).json({status:'error',message:'Acci�n inv�lida.'});
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body as Record<string, unknown> : {};
  if (!verifyCC(req,res,actionId,body)) return;
  if (body.actionId !== actionId) return res.status(400).json({status:'error',message:'Acci�n no coincide.'});
  if (body.target !== 'taller') return res.status(400).json({status:'error',message:'Target no coincide.'});
  if (actionId === 'collector.health.check') return res.json({actionId,target:'taller',status:'ok',correlationId:String(body.correlationId||''),idempotencyKey:String(body.idempotencyKey||''),message:'Producto saludable.',data:{state:'up',product:'taller'},completedAt:new Date().toISOString()});
  return res.status(404).json({status:'error',actionId,target:'taller',message:'Acci�n no habilitada para este producto.',completedAt:new Date().toISOString()});
});

// Identidad del Core (SSO): valida la cookie, canjea /auth/callback, redirige
// al login central cuando no hay sesi�n y deja `req.amg` en las rutas.
app.use(mountAmgAuthMiddleware());

const apiPrefix = `/api/${config.apiVersion}`;
app.use(apiPrefix, amgRouter);
app.use('/api', amgRouter);

const swaggerSpec = swaggerJsdoc({
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Taller Mecánico API',
      version: '1.0.0',
      description: 'API profesional para gestión de talleres mecánicos con multi-tenencia',
    },
    servers: [{ url: `/api/${config.apiVersion}` }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
  },
  apis: ['./src/presentation/routes/*.ts'],
});

app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec));
app.get('/api-docs.json', (_req, res) => res.json(swaggerSpec));

app.get('/', (req, res) => {
  res.json({ message: 'API Taller Mecanico funcionando', version: '1.0.0' });
});

app.use('/health', healthRouter);

app.use(`${apiPrefix}/clientes`, clienteRoutes);
app.use(`${apiPrefix}/vehiculos`, vehiculoRoutes);
app.use(`${apiPrefix}/roles`, rolRoutes);
app.use(`${apiPrefix}/usuarios`, usuarioRoutes);
app.use(`${apiPrefix}/mecanicos`, mecanicoRoutes);
app.use(`${apiPrefix}/piezas`, piezaRoutes);
app.use(`${apiPrefix}/reparaciones`, reparacionRoutes);
app.use(`${apiPrefix}/detalle-reparacion`, detalleReparacionRoutes);
app.use(`${apiPrefix}/facturas`, facturaRoutes);
app.use(`${apiPrefix}/servicios`, servicioRoutes);
app.use(`${apiPrefix}/ubicaciones`, ubicacionRoutes);

// Legacy routes without version prefix
app.use('/api/clientes', clienteRoutes);
app.use('/api/vehiculos', vehiculoRoutes);
app.use('/api/roles', rolRoutes);
app.use('/api/usuarios', usuarioRoutes);
app.use('/api/mecanicos', mecanicoRoutes);
app.use('/api/piezas', piezaRoutes);
app.use('/api/reparaciones', reparacionRoutes);
app.use('/api/detalle-reparacion', detalleReparacionRoutes);
app.use('/api/facturas', facturaRoutes);
app.use('/api/servicios', servicioRoutes);
app.use('/api/ubicaciones', ubicacionRoutes);

const collectDefaultMetrics = client.collectDefaultMetrics;
collectDefaultMetrics();

if (config.nodeEnv === 'production') {
  app.use('/metrics', authMiddleware, async (_req, res) => {
    res.set('Content-Type', client.register.contentType);
    res.end(await client.register.metrics());
  });
} else {
  app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', client.register.contentType);
    res.end(await client.register.metrics());
  });
}

app.use(errorHandler);
export default app;
