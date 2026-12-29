# knowledge · la base de conocimiento del agente

*Knowledge* significa «conocimiento». Esta carpeta es la columna del agente de Vortomi: cómo se comporta, qué puede
hacer y qué sabe de cada empresa. Este archivo no se le envía a la IA.

**Estado (28 de diciembre de 2026):**

| Parte | ¿El agente ya la usa? |
|---|---|
| `platform/` | Sí. El servidor la lee al arrancar: un cambio aquí cambia las respuestas de todas las empresas |
| `business-types/` | Sí. De aquí salen las fichas sugeridas de Ajustes → Agente → Lo que sabe |
| `companies/` | Son ejemplos. Lo de cada empresa real está en la base de datos, con esta misma forma |
| `companies/<empresa>/actions.json` | Todavía no: ninguna empresa puede apagar acciones por separado |

## Quién maneja cada parte

| Carpeta | Quién la maneja | Cuántas hay |
|---|---|---|
| `platform/` | Nosotros, los desarrolladores | Una sola, para todas las empresas |
| `business-types/` | Nosotros, los desarrolladores | Un archivo por rubro |
| `companies/<empresa>/` | Cada empresa, desde su panel | Un grupo de archivos por empresa |

Hay **dos archivos de ajustes** y no se mezclan:

- `platform/settings.json`: los límites de Vortomi y **qué opciones existen** (tonos, horarios, esperas).
- `companies/<empresa>/settings.json`: **qué eligió esa empresa** entre esas opciones.

Una empresa nunca puede poner un valor que no esté en los ajustes generales.

## `platform/` · igual para todas las empresas

| Archivo | Qué contiene |
|---|---|
| `settings.json` | Límites de la IA, de la conversación, del catálogo y de las fichas; opciones que puede elegir cada empresa |
| `rules.json` | Las reglas del agente por secciones, y las reglas que cada empresa puede ajustar (`company_rules`) |
| `actions.json` | Lo que el agente puede hacer: buscar productos, leer una ficha, calcular y registrar un pedido, pasar a una persona |
| `areas.json` | Las áreas (información, ventas, pagos, entregas, reclamos) y las formas de atenderlas |
| `live-data.json` | De qué sección del panel sale cada dato que cambia (horario, tasa, delivery, métodos de pago, pedidos) y cómo se le cuenta a la IA |
| `phrases.json` | Los mensajes fijos del agente (cuando llega un archivo o no se puede leer el catálogo), palabra por palabra |

Detalles de `rules.json`:

- `sections` da el orden en que se arman las instrucciones. `name` es para nosotros; `title`, si lo tiene, es el título
  que lee la IA. `source` dice de dónde sale cada sección: las reglas, los
  datos en vivo, las fichas o las áreas.
- `order` es el lugar de la regla dentro de su sección, y `active: false` la apaga.
- `when` hace que la regla solo se use en un caso, por ejemplo en el primer mensaje. Los casos están en `conditions`.
- Los `{marcadores}` los llena el servidor. No se pueden inventar nuevos.

En `actions.json`, `available: false` significa que el servidor todavía no sabe hacer esa acción. Escribir una acción
aquí no la crea: también hay que programarla.

Los mensajes de pago y de pedido confirmado no están aquí. Son de la sección de pedidos y tienen que salir aunque el
agente esté apagado.

En `areas.json`, un modo con `active: false` tampoco se puede elegir todavía. Los reclamos los atiende una persona
desde el principio; cada empresa lo cambia en Ajustes → Agente → Quién atiende.

**Farmacias y salud:** en los rubros de `settings.json` → `business_types.without_general_advice`, el agente no da
consejos por su cuenta. Es una regla nuestra: la empresa no la ve ni la cambia. No alcanza a un rubro escrito a mano
en «Otro».

## `business-types/` · punto de partida por rubro

Trae las fichas sugeridas de un rubro y las preguntas para llenarlas. Es una ayuda para empezar: la empresa puede
cambiarlo todo. Las que sirven para varios rubros están en `common.json`, y cada rubro nombra las que usa.

Hoy tienen preguntas propias `food`, `auto_parts` y `apparel`. Los demás rubros usan `other.json`.

## `companies/<empresa>/` · lo de cada empresa

| Archivo | Qué contiene |
|---|---|
| `settings.json` | Nombre y rubro; agente encendido, nombre, tono, horario y espera; cómo se atiende cada área |
| `rules.json` | Lo que eligió en las reglas ajustables. Son opciones cerradas, nunca texto libre |
| `facts.json` | Datos cortos y fijos: dirección, redes sociales y otros contactos. La lista está en `platform/settings.json` |
| `documents.json` | Sus fichas de información por tema, cada una con su área, resumen y texto |
| `actions.json` | Qué acciones usa. No puede agregar nuevas ni apagar las obligatorias |

`example-bakery` y `example-auto-parts` son **empresas inventadas**, para probar que el contenido de una nunca aparece
en la otra.

**Las empresas reales no van en esta carpeta.** Su contenido tiene esta misma forma, pero está en la base de datos
(`agent_settings` y `agent_documents`), separado por empresa. Así cada una lo cambia desde su panel sin que haya que publicar una versión nueva.

## Cómo se arma una respuesta

1. Llega un mensaje. Por el número de WhatsApp se sabe de qué empresa es.
2. Se cargan los archivos de `platform/` y el contenido de **esa** empresa.
3. Se arman las instrucciones en el orden de `sections`.
4. Si las fichas suman 4000 letras o menos, la IA las recibe completas. Si suman más, recibe el título y el resumen
   de cada una, y abre la que necesita. No recibe las apagadas ni las de un área que atiende una persona.
5. Los precios, el horario, el delivery y los métodos de pago se leen en ese momento de su sección del panel.

## Reglas para editar

- **No repetir datos que ya tienen su sección** (precios, existencias, horario, tasa, delivery, métodos de pago). Dos
  copias terminan contradiciéndose.
- **Todo lo que dice una ficha se le puede contar a cualquier cliente.** No escribir nada privado.
- **Nunca poner claves, contraseñas ni datos de clientes** en ningún archivo.
- Los modelos de IA se eligen en la consola (Ajustes → Inteligencia artificial) y sus claves están en las variables del
  servidor, no aquí. En `settings.json`, `with_backup` es cuánto se espera a cada uno cuando hay otro detrás. El tope de respuestas al mes también se
  puede cambiar con la variable `AGENT_MONTHLY_REPLY_CAP`, que manda sobre `settings.json`.
- Los nombres de los campos van en inglés. Lo que lee la IA también, y lo que lee el cliente o la empresa, en español.

## Qué pasa si un archivo tiene un error

- En `platform/`: el agente queda apagado para todas las empresas y el registro dice qué archivo y qué campo. La
  bandeja y los mensajes de WhatsApp siguen funcionando. Las pruebas (`npm test`) lo detectan antes de publicar.
- En el contenido de una empresa: no se guarda, y el panel dice qué falta. Las demás empresas no se enteran.
