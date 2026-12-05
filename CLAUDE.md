# CRM Nueva Era Dental

Sistema de gestión para Nueva Era Dental (insumos odontológicos, Mar del Plata): pedidos, presupuestos, tandas de reparto, mostrador, inventario, facturación ARCA, cuenta corriente y agente de WhatsApp.

## Documentos de referencia (leer antes de trabajar)
- `docs/ESPECIFICACION-CRM-NUEVA-ERA-DENTAL.md`: especificación completa. **Es la fuente de verdad.**
- `docs/demo-referencia.html`: demo navegable (escritorio y celular). Define la apariencia y los flujos. Sus datos son inventados.

## Cómo trabajamos
- Se implementa **por etapas** (sección 13 de la especificación), en orden. No se empieza una etapa hasta que la anterior cumple sus criterios de aceptación y sus tests pasan.
- Al empezar cada etapa: proponer un plan breve (archivos, modelos, endpoints, tests) y esperar aprobación antes de escribir código.
- Al terminar cada etapa: correr linters y todos los tests, verificar los criterios de aceptación uno por uno (también en perfil de celular) e informar qué quedó hecho, qué no y qué `TODO(confirmar)` se agregó.
- Hacer commits chicos y descriptivos. Una rama por etapa (`etapa-1-base`, `etapa-2-inventario`, …).
- Si algo de la especificación es ambiguo o contradictorio, preguntar. Lo que está en "Preguntas abiertas" (sección 15) no se inventa: valor configurable con `TODO(confirmar)`.
- Si se toma una decisión técnica que no está en la especificación, anotarla en `docs/decisiones.md`.

## Reglas que no se negocian
- Dinero siempre en **centavos enteros**. Nunca decimales.
- Todo lo que toca stock, plata, comprobantes o numeración va **dentro de una transacción** y tiene test de integración contra MongoDB en modo replica set.
- Nunca commitear secretos. `.env` en `.gitignore`; existe `.env.example` sin valores reales.
- El seed de ejemplo nunca corre en producción.
- Interfaz en español rioplatense con voseo ("Cargá", "Elegí"). Código, variables, colecciones y endpoints en inglés.
- Diseño adaptable: cada pantalla nueva se prueba en 390 px y en escritorio.

## Stack
React + TypeScript + Vite · NestJS · MongoDB 7 (replica set de un nodo, Docker) con Mongoose · Socket.IO · Agenda · pnpm workspaces (`apps/web`, `apps/api`, `packages/shared`). Despliegue en un VPS con Docker Compose y Caddy (sección 18).

## Comandos
(Completar en la etapa 1: instalar, levantar Mongo, correr en desarrollo, tests, lint, seed.)
