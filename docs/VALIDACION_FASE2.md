# Validación fase 2 — ¿está el modelo energético listo para publicar?

Informe de la segunda fase de validación, encargada para reducir dos deudas:
TD-03 (el reparto ICE / MGU-K no está identificado) y TD-04 (la calibración de
Hungría no generaliza).

- Modelo: `ENERGY_MODEL_VERSION 1.0.0` · reglamento `2026-C20-B08`
- Harness: `backend/energy_validation.py` — seis circuitos, doce sesiones
- Detalle crudo: `audit-evidence/phase2-validation.json`, `phase2-console.txt`

```bash
.venv/Scripts/python backend/energy_validation.py
```

---

## Recomendación

## **NOT READY**

**4 de 8 objetivos de publicación cumplidos.**

| Objetivo | Medido | Meta | |
| --- | --- | --- | --- |
| Cierre energético | 0,0000 MJ/vuelta | ≤ 0,10 | **OK** |
| Estabilidad del clipping | 95 % | ≥ 80 % | **OK** |
| Desacuerdo entre compañeros | 7 % (mediana) | ≤ 15 % | **OK** |
| Banda del SoC | ±14 % de la ventana | ≤ 15 % | **OK** |
| Banda de recuperación | ±19 % | ≤ 15 % | no |
| Banda de despliegue | ±34 % | ≤ 20 % | no |
| Área identificada | 0 % de los equipos | ≥ 50 % | no |
| Superclipping (precisión) | 38 % sobre 102 eventos | ≥ 70 % | no |

**Qué sí se puede publicar hoy**, con la puerta de confianza ya implementada:
recuperación por origen, recorte reglamentario (que es OFICIAL, no estimado),
clipping como probabilidad, y el estado **relativo** del ES. El clipping es
estable, la contabilidad cierra exactamente y el desacuerdo entre compañeros
está dentro del umbral físico.

**Qué no.** El **SoC absoluto**, en ningún circuito. Ningún equipo alcanza
`IDENTIFIED` en ninguna sesión, así que la puerta de confianza deja todas las
vueltas en LOW y el nivel absoluto no sale del backend. Eso no es una
precaución añadida al informe: es el comportamiento del código.

---

## Qué cambió respecto a la fase 1

### 1 · Política de calibración: vueltas rápidas, no vueltas de carrera

La calibración identificaba el área resistiva exigiendo que una vuelta **cerrase
energéticamente**, y tomaba las vueltas de una carrera. Las dos mitades estaban
mal. Una vuelta de carrera se conduce con tráfico, gestión de neumáticos y
levantamientos que no tienen nada que ver con la resistencia del coche, y el
requisito de cierre se satisface a sí mismo inflando la resistencia hasta que la
aritmética cuadra.

Ahora la identificación usa **vueltas rápidas**, en este orden: Clasificación,
Clasificación Sprint, Libres. Una vuelta entra sólo si:

- no entra ni sale de boxes, no está neutralizada, no tiene amarilla, no está
  anulada;
- está dentro del **2 %** del mejor crono del propio piloto;
- el detector de lift & coast ya validado encuentra **cero eventos**;
- pasa al menos el 35 % del tiempo a fondo y no más del 13 % levantando.

> El umbral de levantamiento fue 4 % en la primera versión y rechazaba a casi
> toda la parrilla. Una vuelta limpia de Zandvoort pasa del 4 al 9 % del tiempo
> sin gas y sin freno **sólo en transiciones de pedal** entre catorce curvas —
> la pole de VER es 8,8 % con cero eventos de lift & coast. Se estaba
> descartando a los pilotos por conducir curvas.

La carrera pasa a ser dataset de **aplicación y validación**. Nada se puntúa
sobre las vueltas con las que se ajustó.

### 2 · La identificación es un cruce, no un umbral

Dos magnitudes se mueven en sentidos opuestos con el área resistiva:

| cda | energía no suministrable | recuperación inventada |
| --- | --- | --- |
| 0,60 | 0,37 % | 4,85 % |
| 1,00 | 1,17 % | **1,14 %** ← se cruzan aquí |
| 1,40 | 5,75 % | 0,23 % |

La primera versión exigía que las dos bajasen del 1 %, que está **por debajo**
del cruce. Ninguna área lo cumplía, todas las bisecciones se iban a su límite y
todos los equipos salían NOT_IDENTIFIED por una razón que era sobre el umbral y
no sobre el coche.

Ahora se minimiza la peor de las dos —un problema unidimensional bien planteado,
porque una curva sube y la otra baja, así que su máximo tiene forma de V con un
único fondo—. El **valor** en el fondo es un diagnóstico por derecho propio: una
vuelta que el modelo no puede describir a **ninguna** área tiene el suelo alto,
y eso es un fallo distinto de que el área sea simplemente imprecisa.

El intervalo publicado es donde el residual se mantiene dentro del doble de su
mínimo: un intervalo de confianza **medido**, no una tolerancia supuesta.

### 3 · Parámetros por familia de unidad de potencia

Dos equipos que compran el mismo motor comparten aquello que la eficiencia
térmica representa, y **no** comparten chasis. Así que:

| Nivel | Parámetro | Cómo se trata |
| --- | --- | --- |
| Chasis / aero | `cda_eff` | por equipo, agrupando los dos coches |
| Unidad de potencia | `eta_thermal` | **una por familia de PU**, regularizada hacia el prior |
| Conducción | — | nunca un parámetro libre por piloto |

Familias 2026 usadas: Mercedes (Mercedes, McLaren, Williams, Alpine), Ferrari
(Ferrari, Haas, Cadillac), Red Bull Ford (Red Bull, Racing Bulls), Honda (Aston
Martin), Audi (Audi). No está en el reglamento: es el acuerdo de suministro
publicado, y está en una tabla para que sea una sola cosa que corregir.

> Sin regularizar, la misma familia Mercedes salía **0,54 en Zandvoort, 0,42 en
> Spa y 0,44 en Hungría**. Una unidad de potencia no cambia su eficiencia un
> cuarto entre circuitos: lo que se movía era el error específico del circuito,
> y la eficiencia era el parámetro más blando disponible para absorberlo. Con la
> regularización se queda en **0,46–0,48** en los seis.

Audi está sola en su motor, así que su eficiencia **no se busca**: se queda en el
prior y la calibración lo dice, en vez de recorrer una rejilla que sólo movería
el confundimiento de sitio.

### 4 · Tres defectos que el cambio destapó

**La masa de combustible equivocada.** Las vueltas de calibración se evaluaban
con la carga de la sesión de destino: calibrar clasificación (≈10 kg) para
aplicarlo a una carrera (≈55 kg) le decía al modelo que el coche pesaba 45 kg
más de los que pesaba. Pedía potencia que el reglamento prohíbe, el suelo de
factibilidad empujaba el área hacia abajo y **en Hungría clavaba a nueve de once
equipos en 0,55 m²**, la menor que la búsqueda puede devolver.

**El suelo de ruido era el canal de velocidad.** El canal se engancha: mantiene
un valor mientras el régimen sigue subiendo, y luego salta para recuperar. Eso
produce intervalos sueltos que implican 15 m/s² a 200 km/h —1,5 g, que ningún
F1 hace a esa velocidad— y el modelo publicaba potencia imposible en cada
vuelta, a cualquier área. Un suelo de ~0,02 MJ por vuelta que no tenía nada que
ver con el parámetro que se estaba ajustando. Esos intervalos siguen en la
contabilidad energética (un enganche lee de menos y luego de más, y el par casi
se cancela) pero salen de la pregunta «¿podía la unidad de potencia suministrar
este instante?», que no significa nada cuando el instante es un artefacto.

**El límite de recarga por vuelta no se imponía.** El artículo C5.2.10 es un
límite **acumulado**, así que a diferencia de todo lo demás en el modelo no se
puede aplicar muestra a muestra. Sin él, una vuelta de carrera de NOR en Hungría
recuperaba **8,78 MJ** contra un máximo de 8,5. Ahora se agota la asignación de
la vuelta y lo que sobra se registra como exceso y se descuenta de la confianza.

---

## Resultados por circuito

Calibrado siempre sobre la clasificación del propio evento. «Fuera de muestra»
significa que la sesión no aportó ninguna vuelta al ajuste.

| Circuito | Carácter | Residual del ajuste | Recuperación | Despliegue | SoC | Desacuerdo compañeros |
| --- | --- | --- | --- | --- | --- | --- |
| **Hungaroring** R | stop-start, lento | 2,0 % | **±10 %** | **±11 %** | ±6 % | 7 % |
| **Zandvoort** S | carga máxima | 2,5 % | ±17 % | ±32 % | ±21 % | 4 % |
| **Red Bull Ring** R | corto, stop-start | 3,3 % | ±18 % | ±28 % | ±12 % | 10 % |
| **Barcelona** R | referencia | 3,4 % | ±16 % | ±34 % | ±26 % | 6 % |
| **Silverstone** R | rápido | 1,9 % | ±29 % | ±39 % | ±11 % | 8 % |
| **Spa** R | baja resistencia | 5,6 % | ±31 % | ±40 % | ±5 % | 4 % |
| **Spa** Q | baja resistencia | 5,6 % | — **rehusada** | — | — | 4 % |

**Hungría es ahora el mejor circuito del panel** — el único cuya carrera cumple
los dos objetivos de banda. Era el caso problemático de la fase 1. TD-04 queda
cerrada.

### Spa: el modelo se niega

En clasificación de Spa el modelo **rehúsa las seis vueltas**: el recorrido
energético reconstruido sale de 4,5 a 5,7 MJ y no cabe en la ventana de 4 MJ del
artículo C5.2.9. En carrera rehúsa tres de seis.

Spa pasa el **31 % de la vuelta por encima de 290 km/h**, que es donde la
envolvente de C5.2.8 recorta el despliegue y donde el modelo del ICE es menos
fiable: a régimen alto el techo de flujo de combustible es plano, así que la
potencia estimada se queda clavada en su máximo. Si ese máximo es alto de más,
el residuo se va a negativo y el modelo tiene que inventar recuperación — que es
justo lo que mide la restricción «phantom», y en Spa **no baja del 6 % a ninguna
área resistiva**.

Esto es el modelo funcionando: no publica un SoC malo, publica el motivo y se
para. Y marca un límite duro de dónde se puede usar. Está anotado como TD-05.

---

## Matriz de identificabilidad

Dos clases de afirmación distintas, y no se pueden confundir. Un parámetro
**ajustado** tiene un intervalo que se midió. Un parámetro **supuesto** no tiene
intervalo: su entrada dice cuánto mueve la respuesta a lo largo de su rango
previo, que es sensibilidad, y su veredicto es NOT_IDENTIFIED por construcción —
no porque el ajuste fallara sino porque nunca se intentó.

| Parámetro | Clase | Valor | Intervalo / dispersión | Veredicto |
| --- | --- | --- | --- | --- |
| `cda_eff` | ajustado | 0,99 m² (Zandvoort) | **±51 %** del valor | **NOT_IDENTIFIED** |
| `eta_thermal` | ajustado por familia | 0,46–0,48 | 0,02 entre seis circuitos | **WEAKLY_IDENTIFIED** |
| `crr` | supuesto | 0,012 | ±0,004 (prior) | NOT_IDENTIFIED |
| `cla_m2` | supuesto | 5,0 m² | — | NOT_IDENTIFIED |
| `rot_inertia_frac` | supuesto | 0,055 | ±0,025 (prior) | NOT_IDENTIFIED |
| `eta_driveline` | supuesto | 0,95 | ±0,025 (prior) | NOT_IDENTIFIED |
| `mu_long` | supuesto | 1,55 | ±0,20 (prior) | NOT_IDENTIFIED |
| `fuel_kg` | supuesto | 10 / 40 / 55 kg | ±8 kg (prior) | NOT_IDENTIFIED |

**Estado agregado sobre 132 calibraciones equipo × sesión: 12 WEAKLY_IDENTIFIED,
120 NOT_IDENTIFIED, 0 IDENTIFIED.**

El desacuerdo entre compañeros bajó mucho —de hasta el 44 % por piloto en la
fase 1 a una mediana del 4–10 %— pero eso mide **reproducibilidad**, no
exactitud. El intervalo compatible del área sigue siendo del orden del ±50 % de
su propio valor. TD-03 queda **reducida, no cerrada**.

### Correlación ICE / MGU-K

Medida como la correlación entre las dos series estimadas, por circuito:

| | Q | R/S |
| --- | --- | --- |
| Zandvoort | +0,48 | +0,53 |
| Hungaroring | +0,58 | −0,03 |
| Spa | +0,39 | +0,42 |
| Silverstone | +0,40 | +0,40 |
| Red Bull Ring | +0,52 | +0,51 |
| Barcelona | +0,47 | +0,53 |

**Entre +0,39 y +0,58, y positiva.** Se pedía declarar explícitamente si la
correlación es excesiva: **no lo es** bajo el criterio |r| > 0,8. El MGU-K se
define como lo que el ICE no explica, así que una correlación fuerte y negativa
sería la definición repetida; que salga moderada y **positiva** dice que ambas
suben con la demanda total y que la separación tiene algo de contenido propio.

Eso no rescata el despliegue. La correlación dice que los dos no son un simple
balancín; el intervalo del área dice que la escala sigue sin fijarse.

---

## Presupuesto de error de recuperación, por origen

Media sobre las doce sesiones, como porcentaje de la recuperación total:

| Origen | Cuota de la recuperación | Rango entre sesiones |
| --- | --- | --- |
| Frenada | **58,8 %** | 40,1 – 75,4 % |
| **Otra / sin clasificar** | **25,2 %** | 9,5 – 43,4 % |
| Gas parcial | 11,9 % | 7,3 – 23,8 % |
| Lift & coast | 2,6 % | 0,7 – 4,2 % |
| Superclipping | 1,3 % | 0,0 – 4,2 % |
| Bajo umbral | 0,3 % | 0,1 – 0,5 % |

**Un cuarto de la recuperación no tiene mecanismo con nombre.** No se esconde y
no se reparte entre las categorías nombradas: `OTHER_REGEN` es carga a fondo por
debajo de la velocidad a la que el superclipping es creíble, y hasta que exista
una razón física para separarla, ahí se queda. Es la partida que más margen de
mejora tiene del informe.

Banda de recuperación por sesión: **±10 % a ±31 %**, mediana **±19 %**. El
objetivo de ≤15 % se cumple sólo en Hungría.

## Presupuesto de error de despliegue

Banda por sesión: **±11 % a ±40 %**, mediana **±34 %**. El objetivo de ≤20 % se
cumple sólo en la carrera de Hungría (±11 %).

El despliegue depende del reparto ICE / MGU-K, que es exactamente lo que no está
identificado. Esta cifra no bajará sin una fuente independiente del reparto.

## Incertidumbre del SoC

Banda por sesión: **±5 % a ±26 %** de la ventana de 4 MJ, mediana **±14 %**.
Cumple el objetivo de ≤15 %.

Pero la banda mide **estabilidad de la trayectoria**, no si el nivel absoluto
está donde el modelo lo pone. Con cero calibraciones `IDENTIFIED`, la puerta de
confianza deja todas las vueltas en LOW y **el nivel absoluto no se publica en
ninguna**. La banda estrecha describe una forma, no una posición.

---

## Estabilidad del clipping

El área resistiva se lleva a los dos extremos de su **propio intervalo medido** y
se reclasifica la vuelta.

| | Acuerdo intervalo a intervalo |
| --- | --- |
| Mediana sobre doce sesiones | **95 %** |
| Peor sesión | 92 % |

El clipping sobrevive a mover el parámetro dentro de su intervalo de confianza.
Es la clasificación más robusta del modelo, y ahora sale también como
**probabilidad** —una logística en el déficit medido en unidades del suelo de
ruido— en vez de sólo como booleano.

---

## Validación del superclipping

**Sobre qué se compara.** Se pidieron al menos veinte eventos y veinte
no-eventos etiquetados a mano. **Nadie los etiquetó a mano**, y fingir lo
contrario sería lo peor que se puede poner en un informe de validación. Lo que
hay es un **árbitro físico independiente** que mira sólo canales crudos y el
reglamento, nunca la potencia estimada del MGU-K, y contesta la pregunta que se
le haría a una persona:

> el coche va a fondo, sin freno, en recta, rápido, y **está perdiendo
> velocidad**. ¿Es la deceleración mayor de lo que explican por sí solos la
> resistencia aerodinámica, la rodadura y el desnivel?

Si lo es, algo está sacando potencia de las ruedas, y a fondo en recta el único
candidato es el MGU-K. Eso es un hecho sobre la traza de velocidad, no sobre el
modelo. **La limitación:** el árbitro comparte el supuesto de resistencia con el
modelo, así que los dos no son del todo independientes.

| | Antes | Después |
| --- | --- | --- |
| Precisión | **5 %** | **38 %** |
| Recall | 100 % | 43 % |
| Eventos evaluados | 80 | 102 |
| No-eventos | — | 211 |

**Qué se arregló.** El estado descansaba enteramente en el residuo del propio
modelo, y el residuo es negativo dondequiera que la estimación del ICE sea alta
de más — que es una propiedad del mapa del motor, no del coche. Ahora exige
además que el coche esté **visiblemente** perdiendo más velocidad de la que la
resistencia explica. Precisión de 5 % a 38 %.

**Sigue sin ser publicable como detector.** 38 % de precisión significa que
tres de cada cinco eventos marcados no resisten un árbitro independiente. El
superclipping es además sólo el **1,3 %** de la recuperación total, así que su
efecto sobre el balance energético es pequeño — pero es una afirmación llamativa
y no debe hacerse con esta tasa de acierto.

---

## Tarjeta de reglamento

Ya no muestra `4–8.5 MJ`. Ese formato se lee como una medición con barras de
error, y no lo es: es el recorrido de un árbol de decisión que la FIA recorre por
competición.

```
Recarga por vuelta · valor de la prueba    no confirmado públicamente   B7.2.1(b)

Envolvente reglamentaria de recarga por vuelta
  Base                                            8,5 MJ    C5.2.10
  Reducible en ciertos circuitos                  7 MJ      C5.2.10(i)
  En Clasificación y Clas. Sprint, no menos de    4 MJ      C5.2.10(ii)
  Adicional con Overtake (carrera)               +0,5 MJ    C5.2.10(iii)
```

El valor aplicado a la prueba se declara como lo que es. El modelo sigue usando
internamente el **máximo** que permite la envolvente como tope físico duro,
porque superar ése es imposible bajo cualquier determinación de la FIA.

---

## Puerta de confianza

Implementada en el backend, no en el texto del informe:

| Grado | Qué sale |
| --- | --- |
| **HIGH** | SoC absoluto + MJ + banda |
| **MEDIUM** | SoC estimado con banda destacada |
| **LOW** | **Sin porcentaje absoluto.** Sólo estado relativo del ES / ΔSoC |
| **NONE** | Ningún resultado, con el motivo |

En LOW el backend pone a `null` el SoC de salida, el mínimo y el final, y marca
`absolute: false`. No se muestra en gris, ni con una banda más ancha, ni con una
advertencia al lado: no se muestra. Un porcentaje que llega a un lector es un
porcentaje que se citará sin lo que estuviera escrito a su lado.

**Con la calibración actual, las doce sesiones del panel caen en LOW.**

---

## Qué haría falta para READY

En orden de cuánto moverían la aguja:

1. **Una fuente independiente del reparto ICE / MGU-K.** Es la restricción que
   manda. Potencia de la PU publicada por la FIA, un canal de par, o telemetría
   de equipo. Sin ella, el despliegue no baja de ±30 % y `cda_eff` no se
   identifica.
2. **Un mapa del ICE dependiente del régimen**, ajustado sobre varios circuitos
   a la vez con el requisito de que la misma curva sirva para Spa y para
   Hungría. Es lo que arreglaría Spa y bajaría el suelo del ajuste. Línea de
   investigación, no un ajuste de parámetros.
3. **Partir `OTHER_REGEN`**, que es un cuarto de toda la recuperación.
4. **Superclipping con un árbitro de verdad independiente** — o etiquetado
   humano — antes de publicarlo como detector.

Mientras tanto la recomendación se mantiene: publicar la mitad de recuperación,
el recorte reglamentario y el SoC relativo; no publicar el SoC absoluto.
