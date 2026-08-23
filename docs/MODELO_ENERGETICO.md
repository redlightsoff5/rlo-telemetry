# Modelo energético 2026 — metodología, validación e incertidumbre

> **Este documento describe la fase 1.** La calibración cambió por completo en la
> fase 2 —identificación sobre vueltas rápidas de clasificación en vez de cierre
> energético sobre vueltas de carrera, parámetros por familia de unidad de
> potencia, y una puerta de confianza que retiene el SoC absoluto—. Las cifras de
> las secciones C, F y G de más abajo son las de la fase 1 y **ya no son las que
> produce el código**. Para el estado actual y la recomendación de publicación:
> [VALIDACION_FASE2.md](VALIDACION_FASE2.md).

Informe de precisión del modelo que estima la gestión energética de un F1 de
2026 a partir de telemetría pública. Escrito para que alguien que no confía en
él pueda comprobarlo.

- Versión del modelo: `ENERGY_MODEL_VERSION = 1.0.0`
- Versión del reglamento: `2026-C20-B08`
- Código: `backend/regulatory_energy.py`, `backend/energy.py`
- Validación: `backend/validate_energy.py` — **205 comprobaciones, todas pasan**

```bash
.venv/Scripts/python backend/validate_energy.py
```

---

## Resumen ejecutivo

**Lo que el modelo hace bien.** La envolvente reglamentaria es exacta, no
estimada: el artículo C5.2.8 convierte la velocidad medida en un techo de
despliegue en kW mediante una fórmula cerrada, y eso permite decir con precisión
dónde el reglamento recorta la potencia y cuánto. La clasificación energética de
la vuelta particiona el tiempo exactamente una vez por intervalo y el desglose
de recuperación cuadra con su total al quinto decimal. En una sesión donde la
calibración se identifica, la energía recuperada por vuelta queda determinada a
±11–12 %.

**Lo que el modelo no puede hacer.** No puede separar el área resistiva efectiva
de la eficiencia térmica del ICE: están casi confundidas, y el reparto
instantáneo entre motor térmico y MGU-K a carga parcial es estrategia del equipo
que el feed público no publica. La energía desplegada queda a ±24–29 %, y el
nivel absoluto del SoC no queda determinado en una vuelta de clasificación —
sólo su forma relativa. El modelo lo dice en cada vuelta en vez de disimularlo.

**Veredicto.** La estimación es lo bastante sólida para publicar **recuperación,
reparto por origen, recorte reglamentario, clipping relativo y superclipping**.
No lo es para publicar un SoC absoluto como si fuese un dato. La interfaz ya
distingue las dos cosas.

---

## A · Arquitectura del modelo

Tres capas, con tres grados de confianza distintos. La distinción es la decisión
de diseño central: mezclarlas sería presentar una fórmula del reglamento con la
misma incertidumbre que un supuesto sobre el mapa del motor.

| Capa | Qué es | Etiqueta |
| --- | --- | --- |
| 1 · Envolvente reglamentaria | El artículo C5.2.8 evaluado a la velocidad medida, C5.2.11 al régimen medido | **OFICIAL** |
| 2 · Energía en rueda | Balance longitudinal de energía a partir de la traza de velocidad | **DERIVADO** |
| 3 · Reparto ICE / MGU-K | El residuo, sujeto a las restricciones del reglamento | **ESTIMADO** |

```
car_data (FastF1, base de tiempos real, sin remuestrear)
        │
        ├─ condition_lap()        outliers fuera, huecos marcados, perfil de
        │                         altitud y curvatura desde el feed de posición
        │
        ├─ longitudinal_balance() dE_kin + dE_aero + dE_rodadura + dE_desnivel
        │                         por intervalo  →  P_rueda  →  P_cigüeñal
        │
        ├─ ice_power_kw()         techo por flujo de combustible (C5.2.3/C5.2.4)
        │                         Y por tracción; suelo por C5.12.3
        │
        ├─ estimate_mguk_power()  P_K = P_cigüeñal − P_ICE, sujeto a C5.2.7,
        │                         C5.2.8 y C5.2.11. Lo que sobra frenando son
        │                         los frenos de fricción; lo que falta
        │                         propulsando es error del modelo
        │
        ├─ estimate_energy_..()   integra el ES; resuelve E0 como el único
        │                         intervalo compatible con la ventana de 4 MJ
        │
        └─ classify_energy_..()   estados mutuamente excluyentes
```

---

## B · Ecuaciones exactas

### Balance longitudinal, por intervalo

El modelo trabaja en **energía por intervalo**, no en potencia por muestra, y no
es una preferencia estilística. El feed público muestrea a ~4 Hz y el canal de
velocidad se queda enganchado entre actualizaciones: derivarlo muestra a muestra
devuelve 1,9 g de aceleración longitudinal a 180 km/h, que ningún F1 hace.
Integrado sobre el intervalo la parte cinética es exacta y no amplifica ruido.

```
ΔE_cinética  = ½ · m_ef · (v₂² − v₁²)
ΔE_aero      = ½ · ρ · CdA_ef · ∫v³ dt
ΔE_rodadura  = Crr · (m·g·Δs + ½·ρ·ClA·∫v² ds)
ΔE_desnivel  = m · g · Δz
ΔE_rueda     = ΔE_cinética + ΔE_aero + ΔE_rodadura + ΔE_desnivel

P_rueda      = ΔE_rueda / Δt
P_cigüeñal   = P_rueda / η_tr   (si P_rueda > 0)
             = P_rueda · η_tr   (si P_rueda < 0)
```

Sobre una vuelta cerrada el término cinético se telescopa a casi cero, así que
el total de la vuelta lo deciden la resistencia aerodinámica, la rodadura y el
desnivel — no la derivada de un canal ruidoso. Por eso el total es robusto al
muestreo y sensible casi por completo a un solo número.

La rodadura lleva la carga aerodinámica además del peso: a 280 km/h un F1 de
2026 aprieta sus neumáticos con más del doble de su masa, y omitirlo metería
todo eso en el término de resistencia.

### Motor térmico

```
P_ICE_techo_combustible = η_térmica · min(3000, 0,27·N + 165) / 3,6      [kW]
P_ICE_techo_tracción    = μ · s_eje · (m·g + ½·ρ·ClA·v²) · v / η_tr / 1000
P_ICE_techo             = min(los dos anteriores)
P_ICE_suelo             = (−0,0027·N − 30) · ω / 1000                    [C5.12.3]
P_ICE                   = P_ICE_suelo + pedal · (P_ICE_techo − P_ICE_suelo)
```

El techo por flujo de combustible es el reglamento (C5.2.3 y C5.2.4), no una
invención: a 8.000 rpm el tope es 2.325 MJ/h, que al 48 % son 310 kW, unos
370 Nm de un V6 turbo de 1,6 l.

El **techo por tracción** se añadió porque un caso sintético lo exigió. Sin él el
modelo cree que un coche a fondo siempre da la potencia que su asignación de
combustible permite, y a 140 km/h saliendo de una curva lenta eso es
aproximadamente el doble de lo que el eje trasero puede transmitir: el residuo
salía enormemente negativo y el modelo publicaba un coche *recuperando* 200 kW
mientras aceleraba con todo. La vuelta sintética «despliegue puro» —una vuelta
sin un solo levantamiento— volvía con medio megajulio de recuperación encima.

### MGU-K

```
P_K_mec  = P_cigüeñal − P_ICE
techo    = min(envolvente_C5.2.8(v) · η_desp,  500·ω/1000)
suelo    = −min(350, 500·ω/1000 · η_regen) / η_regen
P_K_mec  = clip(P_K_mec, suelo, techo)
P_K_DC   = P_K_mec / η_desp    (desplegando)
         = P_K_mec · η_regen   (recuperando)
```

Lo que el recorte quita tiene **dos significados distintos según el signo**, y
confundirlos fue el primer error grave del modelo:

- **negativo** — la física pedía más retención de la que el MGU-K puede absorber
  legalmente. Eso no es un error: son los frenos de fricción. Frenar desde
  320 km/h libera del orden de 2,5 MW en la rueda y el reglamento limita el
  MGU-K a 350 kW, así que los discos se llevan el otro 85 % en cada frenada
  fuerte. Se guarda como `friction_brake_kw` y **nunca** se cuenta como
  recuperación.
- **positivo** — la física pedía más propulsión de la que el ICE y el MGU-K
  juntos pueden producir. Nada en el coche puede darla, así que es error del
  modelo. Es `shortfall_kw`, y es una de las entradas del grado de confianza.

### Estado del Energy Store

```
E[k+1] = E[k] − P_K_DC[k] · Δt[k]
C[k]   = −Σ P_K_DC·Δt   (acumulado)
0 ≤ E0 + C[k] ≤ W  ∀k   ⟹   E0 ∈ [ −min(C),  W − max(C) ]
```

De ahí salen tres cosas, y las tres se publican en vez de esconderse:

1. si `max(C) − min(C) > W`, la vuelta no se puede reconstruir dentro de la
   ventana reglamentaria: el modelo está mal en algún sitio y lo dice;
2. si el intervalo es estrecho, el nivel absoluto **sí** queda fijado y su
   anchura es la incertidumbre honesta;
3. si el intervalo es ancho, el nivel absoluto está indeterminado y sólo la
   traza **relativa** significa algo. Se toma el punto medio para que ningún
   extremo sature y `absolute` vuelve `False`, de modo que la interfaz muestra
   un delta en vez de inventarse un porcentaje.

**El SoC estimado nunca se pone a 100 % de partida.**

---

## C · Parámetros calibrados

Un solo número se ajusta: el **área resistiva efectiva** `cda_eff`, por equipo y
por prueba. Todo lo demás es un prior con rango, y el rango es lo que recorre el
análisis de sensibilidad.

| Parámetro | Valor | Rango de sensibilidad | Origen |
| --- | --- | --- | --- |
| `mass_kg` | 726/724 kg + 44 kg | — | C4.1 + masa nominal de neumáticos (estimada) |
| `fuel_kg` | 10 / 40 / 55 kg | ±8 kg | por tipo de sesión |
| `cda_eff` | **ajustado** | dispersión medida entre compañeros | cierre energético |
| `cla_m2` | 5,0 m² | — | prior |
| `crr` | 0,012 | ±0,004 | prior |
| `rot_inertia_frac` | 0,055 | ±0,025 | prior |
| `eta_driveline` | 0,95 | ±0,025 | prior |
| `eta_thermal` | 0,48 | ±0,06 | prior |
| `eta_deploy` / `eta_regen` | 0,95 / 0,93 | ±0,03 | prior físico, **no** el 0,97 reglamentario |
| `mu_long` | 1,55 | ±0,20 | prior |
| `rho` | de la meteorología | ±0,04 | AirTemp y Pressure de la sesión |

> El factor 0,97 del reglamento es un coeficiente de policía, no una eficiencia
> medida. Usarlo como si lo fuera sería un error de categoría, y el modelo no lo
> comete.

### Lo que `cda_eff` NO es

**No es un área aerodinámica.** Absorbe también el error del mapa del ICE, con
el que está casi confundida. La prueba está en los datos: ajustada **por piloto**
en el GP de Hungría 2026 da **1,01 m² para NOR y 1,45 m² para PIA** —compañeros
de equipo, mismo coche, un 44 % de diferencia. Eso no son dos coches distintos:
es un parámetro confundido absorbiendo estilo de conducción, y publicarlo como
«resistencia aerodinámica» sería una fabricación.

Por eso se ajusta **por equipo**, agrupando los dos coches, y la discrepancia
entre ellos se conserva y se publica como incertidumbre del propio parámetro en
vez de promediarse. Esa discrepancia hace además un segundo trabajo: convertida
en potencia a velocidad de recta **es** el suelo de ruido del modelo, que es lo
que decide cuánto tiene que caer el despliegue antes de poder llamarlo clipping.
El umbral está medido, no elegido.

### Calibración medida — GP de Países Bajos 2026 (ajustada en el Sprint)

| Equipo | Área ef. (m²) | Rango | Por coche | Residual ajuste | Residual validación | Identificado |
| --- | --- | --- | --- | --- | --- | --- |
| McLaren | 0,888 | 0,87–0,91 | NOR 0,91 · PIA 0,87 | 0,360 MJ | 0,251 MJ | sí |
| Mercedes | 1,003 | 0,94–1,06 | ANT 0,93 · RUS 1,05 | 0,426 MJ | 0,467 MJ | sí |
| Red Bull | 0,869 | 0,83–0,91 | LAW 0,84 · VER 0,92 | 0,218 MJ | 0,259 MJ | sí |
| Ferrari | 1,123 | 1,06–1,18 | HAM 1,09 · LEC 1,20 | 0,305 MJ | 0,617 MJ | sí |
| Racing Bulls | 0,965 | 0,95–0,98 | LIN 0,98 · TSU 0,95 | 0,088 MJ | 0,206 MJ | sí |
| Williams | 0,956 | 0,91–1,00 | ALB 0,91 · SAI 1,00 | 0,209 MJ | 0,561 MJ | sí |
| Aston Martin | 1,124 | 1,09–1,15 | ALO 1,17 · STR 1,11 | 0,297 MJ | 0,394 MJ | sí |
| Haas | 1,156 | 1,14–1,17 | BEA 1,15 · OCO 1,12 | 0,259 MJ | 0,381 MJ | sí |
| Cadillac | 1,119 | 1,10–1,14 | BOT 1,09 · PER 1,13 | 0,042 MJ | 0,300 MJ | sí |
| Alpine | 0,932 | 0,89–0,98 | COL 0,88 · GAS 0,97 | 0,707 MJ | 0,457 MJ | sí |
| **Audi** | 1,113 | 0,91–1,32 | BOR 1,05 · **HUL 1,46** | 0,516 MJ | 1,930 MJ | **NO** |

Diez de once equipos con los dos coches dentro del 12 % (siete de ellos dentro
del 10 %). El que no —Audi, 1,05 frente a 1,46 m²— se marca `identificado NO`,
su umbral de ruido sube a 117 kW y la confianza de sus vueltas baja. El modelo
se delata a sí mismo en vez de esconderlo.

`identificado` mira dos cosas, y hacen falta las dos. Que los dos coches del
equipo coincidan, que dice si el parámetro está absorbiendo estilo de
conducción. Y que el ajuste cierre las vueltas que **no** vio, que dice si lo ha
identificado o simplemente memorizado. En el GP de Hungría 2026 hay equipos que
pasan la primera y fallan la segunda.

**Una vuelta de clasificación no cierra energéticamente**: el piloto llega con
el ES cargado y lo vacía. Por eso la calibración se toma del Sprint o la Carrera
de la misma prueba y se aplica a la clasificación, y la interfaz lo dice.

---

## D · Reglas FIA utilizadas y sus fuentes

Ambos documentos leídos de fia.com el 2026-08-22.

- **FIA 2026 Formula 1 Regulations — Section C [Technical], Issue 20**,
  publicado el 5 de agosto de 2026.
- **FIA 2026 Formula 1 Regulations — Section B [Sporting], Issue 08**,
  publicado el 5 de agosto de 2026.

| Artículo | Qué fija | Cómo se usa |
| --- | --- | --- |
| **C5.2.3 / C5.2.4** | Flujo de energía de combustible ≤ 3000 MJ/h; por debajo de 10.500 rpm ≤ 0,27·N + 165 | Techo del ICE |
| **C5.2.7** | Potencia DC **absoluta** del ERS-K ≤ 350 kW | Techo en ambos sentidos — dice «absolute», no «propulsive» |
| **C5.2.8(i)** | `P = 1800 − 5·v` (v<340); `6900 − 20·v` (340≤v<345); `0` (v≥345) | Envolvente de despliegue. **El recorte empieza en 290 km/h** (1800−5·290 = 350) |
| **C5.2.8(ii)** | `P = 7100 − 20·v` (v<355) con Overtake | 350 kW hasta 337,5 km/h. Sólo Carrera/Sprint |
| **C5.2.8(iii)** | 250 kW por debajo de 310 km/h en sectores designados | Carrera/Sprint, sectores **no públicos** |
| **C5.2.9** | Diferencia máx−mín del estado de carga del ES ≤ **4 MJ** en pista | La ventana dentro de la que vive todo el modelo |
| **C5.2.10** | Recarga ≤ 8,5 MJ por vuelta; reducible a 7 MJ (i); y a no menos de 4 MJ en Clasificación y Clasificación Sprint (ii); +0,5 MJ con Overtake (iii) | Límite por vuelta — **como rango**, ver abajo |
| **C5.2.11** | Par del MGU-K ≤ 500 Nm referido al cigüeñal | Por debajo de ~6.700 rpm limita más que los 350 kW |
| **C5.2.12** | Sin MGU-K por debajo de 50 km/h en salida parada | Documentado |
| **C5.12.3** | Par mínimo del mapa de demanda ≥ −0,0027·N − 30 Nm | Suelo del ICE (freno motor) |
| **C5.12.4–7** | Periodo de potencia limitada: reducción ≤150 kW al inicio, pendiente ≤50/100 kW/s, total ≤700 kW | Por qué «recorte reglamentario» y «clipping» son estados distintos |
| **C5.18.2** | El MGU-K va unido al cigüeñal con relación fija | Por eso el rpm publicado sirve para evaluar C5.2.11 |
| **C4.1** | Masa mínima 726 kg (Clas./Clas. Sprint) o 724 kg + masa nominal de neumáticos | Masa del modelo |
| **B7.2.1(b)** | La FIA entrega a los equipos, cuatro semanas antes, las curvas ajustadas, el límite de recarga aplicado y los sectores | **No es público** |
| **B7.2.1(c)** | Como máximo 12 pruebas por campeonato con recarga reducida, y no más de 4 por debajo de 5 MJ | Acota el rango |
| **B7.2.2** | Overtake sólo existe en Carrera y Sprint | La clasificación usa siempre C5.2.8(i) |

### Por qué el límite de recarga se muestra como rango

Codificar «8,5 MJ» sería incorrecto. Es el techo de un rango cuyo valor aplicado
cambia por circuito y por sesión, y el documento por competición del artículo
B7.2.1(b) se entrega a los Competidores, no al mundo. Así que para una prueba
concreta este módulo resuelve el **marco** exactamente y el **valor aplicado**
sólo como rango:

- Clasificación / Clasificación Sprint: **4 – 8,5 MJ**
- Resto de sesiones: **7 – 8,5 MJ**

Cada límite lleva su `basis`:

| `basis` | Significado |
| --- | --- |
| `REGULATION` | Escrito en el reglamento, aplica siempre |
| `REGULATION_DEFAULT` | El valor por defecto que un documento por prueba puede reducir |
| `NOT_PUBLISHED` | Se decide por competición en un documento no público |

La tarjeta de la interfaz muestra un `NOT_PUBLISHED` como rango, en cursiva y en
gris, para que no pueda leerse como un dato.

---

## E · Tests sintéticos

Doce vueltas construidas a mano, cada una con exactamente un fenómeno en un
sitio conocido. «El modelo detecta superclipping» sólo significa algo cuando ya
se ha demostrado «el modelo detecta superclipping *donde está*», y eso no se
puede demostrar con datos reales donde nadie sabe la respuesta.

| Caso | Qué contiene | Resultado |
| --- | --- | --- |
| A | Despliegue puro, aceleración a fondo | 92 % de la fase clasificada como despliegue; 0 % de recuperación inventada |
| B | Frenada fuerte desde 300 km/h | Cinética entregada 2,86 MJ · recuperada 1,09 MJ · fricción 1,25 MJ |
| C | Lift & coast antes de frenar | 27 % de la vuelta |
| D | Gas parcial con el coche frenando | 67 %, y **no** se llama lift & coast |
| E | Superclipping a fondo a 300 km/h | 60 % · 1,011 MJ · pico −350 kW · recupera, no despliega |
| F | Clipping contra baseline empírica | vuelta débil 31 % · vuelta fuerte 0 % |
| G | Recorte reglamentario | Inicio a 290 km/h exacto; 200 kW a 320 km/h; 0 kW a 345 km/h |
| H | Vuelta mixta | Un estado por intervalo; suman 100 %; desglose y balance cierran |
| I | Saturación del ES | Recorrido 7,49 MJ > 4 MJ ⟹ **rehusada**, con motivo |
| J | Límite de recuperación | 1,84 MJ, dentro del rango; el límite se publica como rango |
| K | Telemetría con ruido | 2 km/h de ruido mueven la recuperación de 1,242 a 1,266 MJ |
| L | Hueco en la traza | Reportado; el intervalo del hueco no aporta energía |

El caso B es el punto del artículo 12 del encargo hecho comprobación: **la caída
de energía cinética NO es la energía recuperada**. Los discos se llevan la mayor
parte.

Los casos A y F encontraron defectos reales del modelo la primera vez que se
ejecutaron —el techo de tracción que faltaba, y una detección de clipping medida
contra el techo reglamentario en lugar de contra el comportamiento del propio
coche—. Ambos están corregidos, y los tests siguen ahí para que no vuelvan.

---

## F · Validación sobre vueltas reales

Cada restricción se vuelve a comprobar **sobre la salida publicada**, no se
supone del código que debía imponerla.

| Comprobación | Artículo | Resultado |
| --- | --- | --- |
| `\|P_K\|` ≤ 350 kW | C5.2.7 | pasa en todas las vueltas |
| Despliegue dentro de la envolvente | C5.2.8 | pasa |
| La envolvente dibujada **es** el artículo a la velocidad dibujada | C5.2.8 | pasa (< 0,02 kW) |
| Recorrido del ES ≤ 4 MJ | C5.2.9 | pasa |
| Recuperación dentro del rango permitido | C5.2.10 | pasa |
| Par del MGU-K al rpm medido | C5.2.11 | pasa |
| Inicio + recuperada − desplegada = final | — | cierra (residual < 0,01 MJ) |
| El desglose suma el total recuperado | — | cierra (< 5·10⁻⁵ MJ) |
| Los estados suman 100 % del tiempo | — | pasa |
| Todo intervalo de superclipping: a fondo, sin freno, cargando | — | 0 incoherentes |
| Toda frenada regenerativa: freno pisado y cargando | — | 0 incoherentes |
| Todo lift & coast: sin gas, sin freno, cargando | — | 0 incoherentes |
| Todo recorte reglamentario: techo realmente reducido | — | 0 incoherentes |

### Resultados — GP de Países Bajos 2026, Clasificación

| Piloto | V | Desplegada | Recuperada | Clipping | Superclip | Recorte reglam. | Confianza |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ANT | 20 | 6,09 MJ | 5,36 MJ | 10,0 % | 3,6 % | 5,5 % | MEDIA |
| NOR | 20 | 5,07 MJ | 5,99 MJ | 12,1 % | 6,4 % | 2,6 % | MEDIA |
| RUS | 19 | 6,12 MJ | 5,67 MJ | 12,8 % | 2,1 % | 7,0 % | MEDIA |
| PIA | 20 | 5,79 MJ | 5,48 MJ | 12,6 % | 6,3 % | 2,5 % | MEDIA |

Los eventos de superclipping de NOR caen donde tienen que caer: 130–196 m
(316→306 km/h), 2884–2982 m (281→260 km/h, −344 kW) y 4174–4232 m — finales de
recta, a fondo, cargando.

---

## G · Análisis de sensibilidad

Cada supuesto se lleva a los dos extremos de su rango físico por separado y la
vuelta se vuelve a resolver. La banda es la suma en cuadratura de las
semi-amplitudes: los parámetros no están correlacionados y sumarlos linealmente
daría una banda tan ancha que no diría nada.

**GP de Países Bajos 2026, Clasificación**

| | ANT | NOR |
| --- | --- | --- |
| Desplegada | 6,09 ± 1,45 MJ (**24 %**) | 5,07 ± 1,46 MJ (**29 %**) |
| Recuperada | 5,36 ± 0,66 MJ (**12 %**) | 5,99 ± 0,67 MJ (**11 %**) |
| SoC | ± 6 % de la ventana | ± 21 % de la ventana |
| Parámetro dominante | `eta_thermal` ±1,30 MJ | `eta_thermal` ±1,35 MJ |
| Segundo | `eta_driveline` ±0,39 MJ | `eta_driveline` ±0,39 MJ |
| Tercero | `cda_m2` ±0,36 MJ | `rot_inertia_frac` ±0,23 MJ |

**La recuperación está mucho mejor determinada que el despliegue** —y esa es la
tesis del diseño—: frenando, el MGU-K está apoyado en su techo de 350 kW, así
que los supuestos apenas lo mueven. El despliegue sí depende del reparto
ICE/MGU-K, que es justo lo que no se puede identificar.

`cda_m2` aparece tercero, no primero, porque su rango sale de la **dispersión
medida entre compañeros de equipo** (±2 % en McLaren, ±5 % en Mercedes) en vez
de un prior de ±22 %. Es una observación, no un supuesto.

> **No es una ley.** En el GP de Hungría 2026, donde el área ajustada sale
> implausiblemente grande (1,4–2,0 m²) y el grado de confianza dice LOW, el
> orden se invierte: recuperación ±21–23 %, despliegue ±12–13 %. Por eso la
> banda se publica por vuelta y la comprobación automática sólo exige el orden
> donde la calibración se identifica.

---

## H · Incertidumbre y confianza

Siete entradas, y cada una sólo puede **bajar** el grado:

| Entrada | Qué mide |
| --- | --- |
| Completitud de telemetría | Canales que la vuelta realmente tiene |
| Consistencia de muestreo | Fracción del tiempo dentro de un intervalo utilizable |
| Residual del modelo | Propulsión que la física pedía y el reglamento no permite |
| Cierre energético | Si la reconstrucción cabe en la ventana de 4 MJ |
| Saturación de restricciones | Cuánto de la vuelta despliega clavada en el techo |
| Incertidumbre de parámetros | Anchura de la banda de sensibilidad |
| Validez de la vuelta | Boxes, neutralizada, amarilla, anulada |

La saturación se mide **sólo en el lado del despliegue**. El lado de la
recuperación *debe* estar apoyado en su techo —es la razón por la que la
recuperación es la mitad bien determinada—, así que penalizarla sería castigar
al modelo por acertar.

Una calibración no identificada resta un punto. Una vuelta que no cabe en la
ventana no produce números: produce el motivo.

---

## I · Residual del modelo

La comprobación obvia es la tentadora y no vale nada. Este estimador **define**
la potencia del MGU-K como lo que el ICE no explica, así que reproducirlo muestra
a muestra devuelve la traza de velocidad exactamente allí donde no muerde
ninguna restricción. Un residual de 0,1 km/h así no es evidencia de nada: es la
definición, repetida. Publicarlo como precisión sería la mentira más halagadora
posible.

El modelo se puntúa sobre las dos cosas que sí puede fallar:

**Violación de restricciones.** Energía que la dinámica exigía y que ni el ICE
ni el MGU-K pueden dar legalmente.

| Piloto | `shortfall` | % de la energía bruta |
| --- | --- | --- |
| ANT (Dutch Q) | 0,457 MJ | 4,0 % |
| NOR (Dutch Q) | 0,060 MJ | 0,6 % |

**Divergencia en simulación libre.** La vuelta se re-simula desde su primera
muestra con el calendario de potencia del modelo, recalculando resistencia
aerodinámica y rodadura a partir de la velocidad **reconstruida** en cada paso.
Nada la corrige por el camino, así que un sesgo pequeño y constante se convierte
en decenas de km/h al final.

| Piloto | RMSE libre | Al cruzar la línea |
| --- | --- | --- |
| ANT (Dutch Q) | 5,89 km/h | −0,73 km/h |
| NOR (Dutch Q) | 6,17 km/h | +0,37 km/h |
| PIA (Dutch Q) | 1,81 km/h | — |
| NOR (Hungría R) | 37,56 km/h | — |

Zandvoort a ~6 km/h de RMSE sobre 71 s en lazo abierto es un modelo que
funciona. Hungría a 37,56 km/h es un modelo que no describe esa vuelta, y el
grado de confianza allí dice LOW por su cuenta.

---

## J · Cierre de conservación de energía

```
ANT · GP de Países Bajos 2026 · Clasificación · V20

ES inicio        1,93 MJ
Recuperada      +5,36 MJ
  ├ Frenada             3,41 MJ
  ├ Gas parcial         0,88 MJ
  ├ Otra                0,53 MJ
  ├ Superclipping       0,35 MJ
  ├ Lift & coast        0,13 MJ
  └ Bajo umbral         0,01 MJ
Desplegada      −6,09 MJ
                ────────
ES final         1,10 MJ

Residual del balance:      0,0000 MJ
Residual del desglose:  < 0,00005 MJ
```

Las dos cerrazones comprueban cosas distintas. La del almacén es aritmética y
tiene que ser exacta salvo redondeo. La del desglose —que los estados de
recuperación sumen el total— es una propiedad de la **clasificación**, y sólo se
cumple porque los estados particionan la vuelta. Si alguna vez fallara, dos
estados estarían reclamando el mismo intervalo.

Esa cerrazón se rompió una vez, por 13 kJ por vuelta: la clasificación llama
«neutro» a todo lo que está por debajo de 15 kW, pero el Energy Store no tiene
banda muerta y esos intervalos lo siguen cargando. Ahora cada estado publica las
dos direcciones por separado y los kilojulios que faltaban aparecen donde
corresponde, visibles, como «bajo umbral».

---

## K · Rendimiento

Una única evaluación del modelo por sesión, piloto y vuelta alimenta el SoC, la
traza de MGU-K, el clipping, el superclipping, el desglose de recuperación, el
mapa de pista y las tablas. La clave de caché lleva la versión del modelo **y**
la del reglamento, así que cambiar cualquiera de las dos invalida todo lo
guardado sin que nadie tenga que acordarse de limpiar nada.

- `/api/v2/energy` (2 pilotos, sesión fría): ~17 s
- `/api/v2/energyranking` (22 pilotos): ~11,5 s
- Ambos, en caliente: instantáneos

---

## Limitaciones conocidas

1. **El reparto instantáneo ICE / MGU-K a carga parcial es estrategia del
   equipo** y el feed público no lo revela. Es la mayor fuente de error.
2. **El nivel absoluto del SoC no queda determinado en una vuelta de
   clasificación.** Se publica la traza relativa, a trazos, y se dice.
3. **El canal DRS viene vacío en 2026** y el estado de Overtake no se publica,
   así que no se puede saber si un tramo corría bajo la envolvente de
   C5.2.8(ii). El modelo usa siempre la normal y lo declara.
4. **Los sectores de C5.2.8(iii) y el límite de recarga aplicado no son
   públicos** (B7.2.1b).
5. **La transición de aerodinámica activa no es observable**, así que no puede
   excluirse como causa de un déficit de despliegue.
6. **El clipping es una afirmación relativa**: «este coche despliega aquí menos
   de lo que despliega él mismo en el resto de la vuelta a la misma velocidad y
   marcha». No es una medida absoluta de energía agotada.
7. **Hungría 2026 calibra mal.** El área efectiva sale implausiblemente grande y
   la confianza baja a LOW. Es un resultado honesto, no un fallo silencioso.
